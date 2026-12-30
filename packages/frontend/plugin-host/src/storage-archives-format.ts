import { z } from 'zod';

import { anchorBlock, anchorId, anchorTransfer } from './anchors-codec';
import { PluginError } from './errors';
import type { Json } from './json';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import { digest } from './resource';
import { sectionNames, type StorageSummary } from './storage-archives-review';

const magic = 'AFFINE-EXTENSION-STORAGE/1\n';
const prefixSize = magic.length + 8 + 64;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const headerLimit = 6 * 1024 * 1024;
const totalLimit = 32 * 1024 * 1024;
export const partLimit = 8 * 1024 * 1024;
const slot = z.number().int().min(0).max(2047);
const key = z.string().max(2048);
const json = z.custom<Json>(value => value !== undefined);
const value = z.union([
  z.object({ data: json }).strict(),
  z.object({ slot }).strict(),
]);
const entry = z.object({ key, value: json }).strict();
const map = (section: 'device' | 'user' | 'workspace') =>
  z
    .object({ section: z.literal(section), items: z.array(entry).max(4096) })
    .strict();
export const storageId = anchorBlock;
const reference = z.object({ doc: storageId, block: storageId }).strict();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const section = z.discriminatedUnion('section', [
  map('device'),
  map('user'),
  map('workspace'),
  z
    .object({
      section: z.literal('local'),
      items: z
        .array(
          z
            .object({
              name: z.string().min(1).max(512),
              version: z.number().int().positive().safe(),
              history: z.number().int().min(0).max(20),
              entries: z
                .array(
                  z
                    .object({ key, value, prior: z.array(value).max(20) })
                    .strict()
                )
                .max(4096),
            })
            .strict()
        )
        .max(256),
    })
    .strict(),
  z
    .object({
      section: z.literal('documents'),
      items: z
        .array(
          reference
            .extend({
              records: z.array(entry).max(4096),
              texts: z
                .array(
                  z
                    .object({
                      key: z.string().min(1).max(256),
                      value: z.string().min(1),
                    })
                    .strict()
                )
                .max(512),
              anchors: z
                .array(
                  z.object({ id: anchorId, value: anchorTransfer }).strict()
                )
                .max(2048),
              textDigest: sha.optional(),
            })
            .strict()
        )
        .max(4096),
    })
    .strict(),
  z
    .object({
      section: z.literal('files'),
      items: z
        .array(
          z
            .object({
              key: z.string().min(1).max(1024),
              mime: z
                .string()
                .max(256)
                .regex(/^[ -~]*$/),
              slot,
              refs: z
                .array(z.union([z.literal('workspace'), reference]))
                .min(1)
                .max(1024),
            })
            .strict()
        )
        .max(512),
    })
    .strict(),
]);
export type StoredSection = z.infer<typeof section>;
export type StoredLocal = Extract<StoredSection, { section: 'local' }>;
export type StoredNotes = Extract<StoredSection, { section: 'documents' }>;
export type StoredFiles = Extract<StoredSection, { section: 'files' }>;
const part = z
  .object({ size: z.number().int().min(0).max(partLimit), sha256: sha })
  .strict();
const index = z
  .object({
    formatVersion: z.literal(1),
    extensionId: z.string().min(1).max(256),
    extensionVersion: z.string().min(1).max(256),
    owner: sha,
    notes: z.array(storageId).max(16),
    sections: z.array(section).min(1).max(sectionNames.length),
    parts: z.array(part).max(2048),
  })
  .strict();
type Directory = z.infer<typeof index>;
export type StorageArchive = {
  index: Directory;
  parts: ArrayBuffer[];
  digest: string;
  bytes: number;
  summaries: StorageSummary[];
};
export const invalidStorage = () =>
  new PluginError(
    'invalid',
    'Select a complete extension storage archive for this account and workspace'
  );
export const storageLimit = () =>
  new PluginError('limit', 'Choose fewer storage sections or notes');
export const staleStorage = () =>
  new PluginError('stale', 'Review the current storage entries again');

export function unique(keys: string[]) {
  if (new Set(keys).size !== keys.length) throw invalidStorage();
}

export function headerSize(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

/** Limit JSON before nested validation and before sorting or cloning values.
 * Require exactly the compact JSON representation emitted by this host. */
function checked(text: string) {
  let count = 0;
  try {
    const raw: unknown = JSON.parse(text);
    const visit = (item: unknown, depth: number) => {
      if (++count > 160000 || depth > 32) throw invalidStorage();
      if (item && typeof item === 'object') {
        const children = Object.values(item);
        if (children.length > 4096) throw invalidStorage();
        for (const child of children) visit(child, depth + 1);
      }
    };
    visit(raw, 0);
    if (JSON.stringify(raw) !== text) throw invalidStorage();
    const result = index.safeParse(raw);
    if (result.success) return result.data;
  } catch {
    // Surface the same failure for invalid encoding and invalid structure.
  }
  throw invalidStorage();
}

function describe(data: Directory): StorageSummary[] {
  unique(data.sections.map(({ section }) => section));
  unique(data.notes);
  let next = 0;
  const included = (id: string) => {
    if (!data.notes.includes(id)) throw invalidStorage();
  };
  const summaries = data.sections.map(section => {
    const summary: StorageSummary = {
      section: section.section,
      entries: section.items.length,
      conflicts: 0,
      unchanged: 0,
      history: 0,
      bytes: headerSize(section),
    };
    const slot = (position: number) => {
      const part = data.parts[position];
      if (!part || position !== next++) throw invalidStorage();
      summary.bytes += part.size;
    };
    if (section.section === 'local') {
      unique(section.items.map(({ name }) => name));
      summary.entries = 0;
      for (const collection of section.items) {
        unique(collection.entries.map(({ key }) => key));
        summary.entries += collection.entries.length;
        for (const item of collection.entries) {
          if (item.prior.length > collection.history) throw invalidStorage();
          summary.history += item.prior.length;
          for (const saved of [item.value, ...item.prior])
            if ('slot' in saved) slot(saved.slot);
        }
      }
    } else if (section.section === 'files') {
      unique(section.items.map(({ key }) => key));
      for (const file of section.items) {
        slot(file.slot);
        unique(
          file.refs.map(ref => {
            if (ref === 'workspace') return ref;
            included(ref.doc);
            return ref.doc + '/' + ref.block;
          })
        );
      }
    } else if (section.section === 'documents') {
      unique(section.items.map(row => row.doc + '/' + row.block));
      const anchors: string[] = [];
      summary.entries = 0;
      for (const row of section.items) {
        included(row.doc);
        unique(row.records.map(({ key }) => key));
        unique(row.texts.map(({ key }) => key));
        for (const anchor of row.anchors)
          anchors.push(row.doc + '/' + anchor.id);
        if (
          Boolean(row.textDigest) !==
          row.anchors.some(a => a.value.point.kind === 'text')
        )
          throw invalidStorage();
        summary.entries +=
          row.records.length + row.texts.length + row.anchors.length;
      }
      unique(anchors);
    } else unique(section.items.map(({ key }) => key));
    if (summary.entries > 4096) throw storageLimit();
    return summary;
  });
  if (next !== data.parts.length) throw invalidStorage();
  return summaries;
}

export class StorageBuffer {
  private size = 0;
  private header = 0;
  readonly parts: ArrayBuffer[] = [];

  add(bytes: ArrayBuffer) {
    this.size += bytes.byteLength;
    if (
      bytes.byteLength > partLimit ||
      this.size > totalLimit ||
      this.parts.length >= 2048
    )
      throw storageLimit();
    return this.parts.push(bytes) - 1;
  }

  measure(value: unknown) {
    this.header += headerSize(value);
    if (this.header > headerLimit) throw storageLimit();
  }
}

export async function packStorage(
  info: Omit<Directory, 'parts' | 'formatVersion'>,
  buffer: StorageBuffer,
  signal: AbortSignal
) {
  const parts: Directory['parts'] = [];
  for (const data of buffer.parts) {
    signal.throwIfAborted();
    parts.push({ size: data.byteLength, sha256: await digest(data) });
  }
  const header = JSON.stringify({ formatVersion: 1, ...info, parts });
  const data = encoder.encode(header);
  if (data.length > headerLimit) throw storageLimit();
  const summaries = describe(checked(header));
  const hash = await digest(data);
  const bytes = data.length.toString(16).padStart(8, '0');
  signal.throwIfAborted();
  const blob = new Blob([magic, bytes, hash, data, ...buffer.parts], {
    type: 'application/octet-stream',
  });
  if (blob.size > totalLimit) throw storageLimit();
  return { blob, summaries, digest: hash };
}

export async function unpackStorage(
  blob: Blob,
  extensionId: string,
  owner: string,
  signal: AbortSignal
): Promise<StorageArchive> {
  if (blob.size > totalLimit) throw storageLimit();
  if (blob.size < prefixSize) throw invalidStorage();
  const bytes = (at: number, n: number) =>
    abortable(signal, readBlob(blob.slice(at, at + n)));
  const decode = (data: ArrayBuffer) => {
    try {
      return decoder.decode(data);
    } catch {
      throw invalidStorage();
    }
  };
  const prefix = decode(await bytes(0, prefixSize));
  if (
    !prefix.startsWith(magic) ||
    !/^[a-f0-9]{72}$/.test(prefix.slice(magic.length))
  )
    throw invalidStorage();
  const length = Number.parseInt(
    prefix.slice(magic.length, magic.length + 8),
    16
  );
  if (!length || length > headerLimit || length + prefixSize > blob.size)
    throw invalidStorage();
  const header = await bytes(prefixSize, length);
  const hash = await digest(header);
  if (hash !== prefix.slice(-64)) throw invalidStorage();
  const data = checked(decode(header));
  if (data.extensionId !== extensionId || data.owner !== owner)
    throw invalidStorage();
  const summaries = describe(data);
  const parts: ArrayBuffer[] = [];
  let at = prefixSize + length;
  for (const { size, sha256 } of data.parts) {
    signal.throwIfAborted();
    if (at + size > blob.size) throw invalidStorage();
    const part = await bytes(at, size);
    if ((await digest(part)) !== sha256) throw invalidStorage();
    parts.push(part);
    at += size;
  }
  if (at !== blob.size) throw invalidStorage();
  return { index: data, parts, summaries, digest: hash, bytes: at };
}
