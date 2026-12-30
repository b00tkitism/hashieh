import { endKey } from '@affine/realtime/record-edges';
import {
  recordId,
  recordKey,
  type RecordType,
  type RecordValues,
} from '@affine/realtime/records';
import { z } from 'zod';

import { PluginError } from './errors';
import {
  type ArchivedRelationship,
  type inspectArchive,
  invalidArchive,
} from './record-archives-format';
import type { ImportRow, mapping } from './record-archives-map';
import type { recordFiles } from './record-files';
import type { recordRelationships } from './record-relationships';
import { digest } from './resource';

const checkpoint = z
  .object({
    version: z.literal(1),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    offset: z.number().int().min(0).max(40000),
    pending: z.number().int().min(1).max(40000).optional(),
    links: z.number().int().min(0).max(4096),
  })
  .strict();
export const restoreOptions = z
  .object({
    ids: z
      .array(
        z.object({ type: recordKey, from: recordId, to: recordId }).strict()
      )
      .max(20000)
      .optional(),
    checkpoint: checkpoint.optional(),
  })
  .strict();
type Archive = Awaited<ReturnType<typeof inspectArchive>>;
const keyOf = (item: { type: string; id: string }) => item.type + '/' + item.id;
export const restoreConflict = () =>
  new PluginError(
    'conflict',
    'Check the destination records or choose new IDs'
  );
export const staleRestore = () =>
  new PluginError('stale', 'Review an up-to-date import page');

// Work only on verified, private decoded data. Check references against the
// original key set before substitution so mapping cannot hide a missing row.
function remap(
  archive: Archive,
  ids: NonNullable<z.infer<typeof restoreOptions>['ids']>
) {
  const sources = new Set(archive.records.map(keyOf));
  const map = new Map<string, string>();
  for (const { type, from, to } of ids) {
    const key = type + '/' + from;
    if (!sources.has(key) || map.has(key)) throw invalidArchive();
    map.set(key, to);
  }
  const id = (type: string, value: string) => {
    const key = type + '/' + value;
    if (!sources.has(key)) throw invalidArchive();
    return map.get(key) ?? value;
  };
  const specs = new Map(archive.index.types.map(type => [type.type, type]));
  const targets = new Set<string>();
  for (const row of archive.records) {
    row.id = id(row.type, row.id);
    if (targets.has(keyOf(row))) throw restoreConflict();
    targets.add(keyOf(row));
    for (const field of specs.get(row.type)?.fields ?? []) {
      if (field.kind !== 'reference' || !field.targetType) continue;
      const prior = row.values[field.key];
      if (typeof prior === 'string')
        row.values[field.key] = id(field.targetType, prior);
    }
  }
  for (const file of archive.files.values()) file.id = id(file.type, file.id);
  for (const { value } of archive.relationships)
    for (const point of [value.from, value.to])
      if (point.kind === 'record') point.id = id(point.type, point.id);
}

export async function planRestore(
  archive: Archive,
  input: z.infer<typeof restoreOptions>,
  destination: {
    stamp: string;
    account?: string;
    version: string;
    release?: string;
    types: RecordType[];
    fields: z.infer<typeof mapping>[];
  }
) {
  const ids = input.ids ?? [];
  const fingerprint = await digest(
    new TextEncoder().encode(
      JSON.stringify([archive.headerHash, destination, ids])
    )
  );
  if (input.checkpoint && input.checkpoint.fingerprint !== fingerprint)
    throw staleRestore();
  remap(archive, ids);
  const cursor: z.infer<typeof checkpoint> = input.checkpoint ?? {
    version: 1 as const,
    fingerprint,
    offset: 0,
    links: 0,
  };
  return cursor;
}

export type RestorePlan = Awaited<ReturnType<typeof planRestore>>;

// A checkpoint is caller-held progress, never a read, write or linking right.
// An interrupted response may leave a fully committed row with fresh file IDs.
// Compare the attachment bytes, not IDs, before deciding a write is redundant.
export async function reconcileRow(
  row: ImportRow,
  deferred: ImportRow | undefined,
  actual: RecordValues,
  read: ReturnType<typeof recordFiles>['api']['readAttachment'],
  ws: { id: string },
  signal: AbortSignal
) {
  const expected = { ...row.values };
  for (const file of row.files) {
    const { type, id, field } = file;
    const value = actual[field];
    if (typeof value !== 'string') throw restoreConflict();
    const blob = await read(ws, { type, id, field, file: value }, { signal });
    if (
      blob.size !== file.bytes ||
      blob.type !== file.mime ||
      (await digest(await blob.arrayBuffer())) !== file.sha256
    )
      throw restoreConflict();
    expected[field] = value;
  }
  // An optional cycle is either not linked yet or fully linked in its own
  // atomic row edit. Never replace a different or partially edited link set.
  const linked =
    !!deferred &&
    Object.keys(deferred.values).some(key => Object.hasOwn(actual, key));
  if (linked) Object.assign(expected, deferred.values);
  if (
    Object.keys(actual).length !== Object.keys(expected).length ||
    Object.entries(expected).some(
      ([field, value]) =>
        JSON.stringify(actual[field]) !== JSON.stringify(value)
    )
  )
    throw restoreConflict();
  return linked;
}

export async function hasRelationship(
  { type, value }: ArchivedRelationship,
  list: ReturnType<typeof recordRelationships>['api']['list'],
  ws: { id: string },
  signal: AbortSignal
) {
  const rows = await list(
    ws,
    { type, key: value.key, endpoint: value.from, side: 'from' },
    { signal }
  );
  return rows.some(
    item => !item.missing.length && endKey(item.to) === endKey(value.to)
  );
}
