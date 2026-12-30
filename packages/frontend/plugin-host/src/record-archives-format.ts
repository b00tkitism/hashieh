import {
  type EdgeDraft,
  edgeDraft,
  edgeLimit,
  planEdges,
} from '@affine/realtime/record-edges';
import { contentType, filePartSize } from '@affine/realtime/record-files';
import {
  boundedValues,
  extensionName,
  type RecordData,
  recordDefinitions,
  recordId,
  recordIdentity,
  recordKey,
  type RecordType,
  type RecordValues,
  recordValues,
  relatedCondition,
  validateChanges,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import { parse, PluginError } from './errors';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import { digest } from './resource';

const magic = 'AFFINE-EXTENSION-RECORDS/1\n';
const prefixSize = magic.length + 8 + 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const maxBytes = 128 * 1024 * 1024;
const maxHeader = 2 * 1024 * 1024;
const maxParts = 4096;
const maxFiles = 1024;
const maxRows = 20000;
export const invalidArchive = () =>
  new PluginError('invalid', 'Select a complete, undamaged record archive');
export const archiveLimit = () =>
  new PluginError('limit', 'Choose a smaller record archive');
const info = {
  type: recordKey,
  bytes: z.number().int().positive().max(filePartSize),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
};
const asset = z
  .object({
    ...info,
    kind: z.literal('file'),
    field: recordKey,
    id: recordId,
    file: recordId,
    mime: contentType,
  })
  .strict();
const part = z.discriminatedUnion('kind', [
  z
    .object({
      ...info,
      kind: z.literal('rows'),
      count: z.number().int().min(1).max(50),
    })
    .strict(),
  asset,
  z
    .object({
      ...info,
      kind: z.literal('relationships'),
      count: z.number().int().min(1).max(edgeLimit),
      source: info.sha256.optional(),
    })
    .strict(),
]);
const manifest = z
  .object({
    version: z.literal(1),
    extensionId: extensionName,
    extensionVersion: recordIdentity.shape.packageVersion,
    createdAt: z.number().int().nonnegative().safe(),
    types: recordDefinitions,
    parts: z.array(part).max(maxParts),
  })
  .strict();
const row = z
  .object({
    id: recordId,
    sequence: z.number().int().positive().safe().optional(),
    createdAt: z.number().int().nonnegative().safe().optional(),
    updatedAt: z.number().int().nonnegative().safe().optional(),
    values: z.custom<RecordValues>(boundedValues).pipe(recordValues),
  })
  .strict();
const rows = z.array(row).min(1).max(50);
export type ArchiveManifest = z.infer<typeof manifest>;
type Entry = z.infer<typeof part>;
export type ArchivedFile = z.infer<typeof asset> & { blob: Blob };
export type ArchivedRelationship = { type: string; value: EdgeDraft };
export type ArchivedRecord = z.infer<typeof row> & { type: string };

function json(data: ArrayBuffer, index = false): unknown {
  try {
    const string = decoder.decode(data);
    const value: unknown = JSON.parse(string);
    // Bound the tree before constructing validation errors or recursively
    // serializing it. A small byte budget alone allows very large item counts.
    const directory =
      index && value && typeof value === 'object' && 'parts' in value
        ? value.parts
        : undefined;
    const inspect = (item: unknown, depth: number): void => {
      if (depth > 12) throw invalidArchive();
      if (Array.isArray(item)) {
        if (item.length > (item === directory ? maxParts : 128))
          throw invalidArchive();
        for (const entry of item) inspect(entry, depth + 1);
      } else if (item !== null && typeof item === 'object') {
        const keys = Object.keys(item);
        if (keys.length > 64) throw invalidArchive();
        for (const key of keys)
          inspect((item as Record<string, unknown>)[key], depth + 1);
      }
    };
    inspect(value, 0);
    // The writer uses compact JSON. Reject duplicate keys that could be
    // interpreted differently by another importer.
    if (JSON.stringify(value) !== string) throw invalidArchive();
    return value;
  } catch {
    throw invalidArchive();
  }
}

function validate(spec: RecordType, values: ArchivedRecord['values']) {
  if (
    !boundedValues(values) ||
    validateRecord(spec, values).issues.length ||
    encoder.encode(JSON.stringify(values)).length > 32 * 1024
  )
    throw invalidArchive();
}

const edgePage = z.array(edgeDraft).min(1).max(edgeLimit);
function validateRelationships(
  spec: RecordType,
  items: EdgeDraft[],
  references: Set<string>
) {
  if (
    !spec.relationships ||
    planEdges(
      '',
      spec.relationships,
      [],
      items.map(value => ({ operation: 'link', value })),
      () => crypto.randomUUID()
    ).status !== 'applied'
  )
    throw invalidArchive();
  let native = false;
  for (const item of items) {
    for (const endpoint of [item.from, item.to]) {
      if (endpoint.kind === 'record')
        references.add(endpoint.type + '/' + endpoint.id);
      else native = true;
    }
  }
  return native;
}

export function newArchive(
  extensionId: string,
  extensionVersion: string,
  types: RecordType[],
  signal: AbortSignal
) {
  const index: ArchiveManifest = {
    version: 1,
    extensionId,
    extensionVersion,
    createdAt: Date.now(),
    types,
    parts: [],
  };
  const parts: Blob[] = [];
  let bytes = 0;
  let records = 0;
  let files = 0;
  let relationships = 0;
  const linked = new Set<string>();
  const known = new Set<string>();
  const references = new Set<string>();
  const warnings = new Set<'transition' | 'references' | 'retired'>();
  function add(entry: Entry, part: Blob) {
    signal.throwIfAborted();
    bytes += part.size;
    if (
      bytes > maxBytes ||
      parts.length >= maxParts ||
      entry.bytes > filePartSize
    )
      throw archiveLimit();
    index.parts.push(entry);
    parts.push(part);
  }
  return {
    async rows(spec: RecordType, items: RecordData[]) {
      const type = spec.type;
      records += items.length;
      if (records > maxRows) throw archiveLimit();
      const page = items.map(
        ({ id, sequence, createdAt, updatedAt, values }) => {
          validate(spec, values);
          for (const { code } of validateChanges(spec, 'admin', values))
            if (code === 'transition' || code === 'retired') warnings.add(code);
          const key = type + '/' + id;
          if (known.has(key)) throw invalidArchive();
          known.add(key);
          for (const field of spec.fields) {
            const value = values[field.key];
            if (field.kind === 'reference' && typeof value === 'string') {
              references.add(field.targetType + '/' + value);
              if (relatedCondition(spec, field.key)) warnings.add('transition');
            }
          }
          return { id, sequence, createdAt, updatedAt, values };
        }
      );
      const data = encoder.encode(JSON.stringify(page));
      const sha256 = await digest(data);
      add(
        {
          kind: 'rows',
          type,
          count: page.length,
          bytes: data.byteLength,
          sha256,
        },
        new Blob([data])
      );
    },
    async relationships(spec: RecordType, items: EdgeDraft[], source?: string) {
      if (linked.has(spec.type)) throw invalidArchive();
      linked.add(spec.type);
      const page = parse(edgePage, items);
      const native = validateRelationships(spec, page, references);
      if (native !== Boolean(source)) throw invalidArchive();
      relationships += page.length;
      const data = encoder.encode(JSON.stringify(page));
      const sha256 = await digest(data);
      add(
        {
          kind: 'relationships',
          type: spec.type,
          count: page.length,
          source,
          bytes: data.byteLength,
          sha256,
        },
        new Blob([data])
      );
    },
    async file(
      ref: { type: string; id: string; field: string; file: string },
      file: Blob
    ) {
      if (++files > maxFiles) throw archiveLimit();
      const data = await abortable(signal, readBlob(file));
      const sha256 = await digest(data);
      add(
        {
          kind: 'file',
          ...ref,
          mime: file.type,
          bytes: data.byteLength,
          sha256,
        },
        file
      );
    },
    async finish() {
      if ([...references].some(target => !known.has(target)))
        throw invalidArchive();
      parse(manifest, index);
      const header = encoder.encode(JSON.stringify(index));
      if (
        header.byteLength > maxHeader ||
        header.byteLength + prefixSize + bytes > maxBytes
      )
        throw archiveLimit();
      const sha256 = await digest(header);
      signal.throwIfAborted();
      const prefix =
        magic + header.byteLength.toString(16).padStart(8, '0') + sha256;
      const blob = new Blob([prefix, header, ...parts], {
        type: 'application/octet-stream',
      });
      if (references.size) warnings.add('references');
      return { blob, records, files, relationships, warnings: [...warnings] };
    },
  };
}

export async function inspectArchive(
  blob: Blob,
  owner: string,
  signal: AbortSignal,
  progress: (done: number, total: number) => void
) {
  if (blob.size > maxBytes) throw archiveLimit();
  if (blob.size <= prefixSize) throw invalidArchive();
  const bytes = (start: number, length: number) =>
    abortable(signal, readBlob(blob.slice(start, start + length)));
  let prefix: string;
  try {
    prefix = decoder.decode(await bytes(0, prefixSize));
  } catch {
    signal.throwIfAborted();
    throw invalidArchive();
  }
  if (
    !prefix.startsWith(magic) ||
    !/^[a-f0-9]{72}$/.test(prefix.slice(magic.length))
  )
    throw invalidArchive();
  const size = Number.parseInt(
    prefix.slice(magic.length, magic.length + 8),
    16
  );
  if (!size || size > maxHeader || prefixSize + size > blob.size)
    throw invalidArchive();
  const header = await bytes(prefixSize, size);
  if ((await digest(header)) !== prefix.slice(-64)) throw invalidArchive();
  const result = manifest.safeParse(json(header, true));
  if (!result.success || result.data.extensionId !== owner)
    throw invalidArchive();
  const index = result.data;
  const types = new Map(index.types.map(spec => [spec.type, spec]));
  const records: ArchivedRecord[] = [];
  const files = new Map<string, ArchivedFile>();
  const linked = new Set<string>(),
    references = new Set<string>();
  const relationships: ArchivedRelationship[] = [];
  let source: string | undefined;
  let offset = prefixSize + size,
    done = 0;
  progress(done, index.parts.length);
  for (const part of index.parts) {
    signal.throwIfAborted();
    const spec = types.get(part.type);
    if (!spec || offset + part.bytes > blob.size) throw invalidArchive();
    const data = await bytes(offset, part.bytes);
    if ((await digest(data)) !== part.sha256) throw invalidArchive();
    if (part.kind === 'rows') {
      if (records.length + part.count > maxRows) throw archiveLimit();
      const page = rows.safeParse(json(data));
      if (!page.success || page.data.length !== part.count)
        throw invalidArchive();
      for (const entry of page.data) {
        validate(spec, entry.values);
        records.push({ type: spec.type, ...entry });
      }
    } else if (part.kind === 'relationships') {
      if (linked.has(spec.type)) throw invalidArchive();
      linked.add(spec.type);
      const page = edgePage.safeParse(json(data));
      if (!page.success || page.data.length !== part.count)
        throw invalidArchive();
      const native = validateRelationships(spec, page.data, references);
      if (native !== Boolean(part.source)) throw invalidArchive();
      if (part.source) {
        if (source && source !== part.source) throw invalidArchive();
        source = part.source;
      }
      for (const value of page.data)
        relationships.push({ type: spec.type, value });
    } else {
      if (files.size >= maxFiles) throw archiveLimit();
      if (files.has(part.file)) throw invalidArchive();
      // Snapshot the checked bytes. A file chosen from disk can change.
      files.set(part.file, {
        ...part,
        blob: new Blob([data], { type: part.mime }),
      });
    }
    offset += part.bytes;
    progress(++done, index.parts.length);
    if (done % 8 === 0)
      await abortable(
        signal,
        new Promise<void>(resolve => setTimeout(resolve, 0))
      );
  }
  if (offset !== blob.size) throw invalidArchive();
  if (references.size) {
    const known = new Set(records.map(item => item.type + '/' + item.id));
    if ([...references].some(id => !known.has(id))) throw invalidArchive();
  }
  return {
    index,
    records,
    files,
    relationships,
    source,
    headerHash: prefix.slice(-64),
  };
}
