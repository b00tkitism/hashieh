import {
  type RecordTransaction,
  retryKey,
  transaction,
} from '@affine/realtime/record-commit';
import { matchesEdge } from '@affine/realtime/record-edges';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import { stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { type BulkChange, parseChanges } from './record-bulk-data';
import { hierarchyPatch, movePosition } from './record-hierarchy';

const revision = z.string().min(1).max(128);
const target = z
  .object({ type: recordKey, id: recordId, version: revision })
  .strict();
const remove = target.extend({ action: z.literal('remove') });
const move = target.extend({
  action: z.literal('move'),
  destination: movePosition,
});
const end = target.extend({ version: revision.nullable() });
const relationship = z
  .object({ type: recordKey, key: recordKey, from: end, to: end })
  .strict();
export const relationshipEdit = z.discriminatedUnion('action', [
  relationship.extend({ action: z.literal('link') }),
  relationship.extend({ action: z.literal('unlink'), id: recordId }),
]);

const request = z
  .object({
    retryKey,
    origin: recordId.optional(),
    changes: z.unknown(),
    relationships: z.array(relationshipEdit).min(1).max(15).optional(),
  })
  .strict();

type Definition = (type: string) => RecordType;
type Row = BulkChange | z.infer<typeof remove>;
const invalid = () =>
  new PluginError(
    'invalid',
    'Select distinct records and declared record-to-record relationships'
  );

export function commitInput(
  input: unknown,
  definition: Definition,
  workspaceId: string
) {
  const { retryKey, origin, changes, relationships } = parse(request, input);
  if (!Array.isArray(changes) || !changes.length) throw invalid();
  if (changes.length + (relationships?.length ?? 0) > 16)
    throw new PluginError('limit', 'Use at most sixteen changes');
  const ids = new Set<string>();
  const rows: Row[] = changes.map(item => {
    let row: Row;
    if (item?.action === 'remove') row = parse(remove, item);
    else if (item?.action === 'move') {
      const { type, id, version, destination } = parse(move, item);
      row = {
        action: 'update',
        id,
        type,
        version,
        values: hierarchyPatch(definition(type), destination),
      };
    } else row = parseChanges([item])[0];
    const key = row.type + '/' + row.id;
    if (ids.has(key)) throw invalid();
    ids.add(key);
    return row;
  });
  for (const { type, key, from, to } of relationships ?? []) {
    const declaration = definition(type).relationships?.find(
      r => r.key === key
    );
    if (
      !declaration ||
      !matchesEdge(workspaceId, declaration, {
        key,
        from: { kind: 'record', type: from.type, id: from.id },
        to: { kind: 'record', type: to.type, id: to.id },
      })
    )
      throw invalid();
    definition(from.type);
    definition(to.type);
  }
  const plan = (base: string): RecordTransaction => {
    const strip = (version: string) => {
      if (
        !version.startsWith(base) ||
        !recordId.safeParse(version.slice(base.length)).success
      )
        throw stale();
      return version.slice(base.length);
    };
    const ref = ({ id, type, version }: z.infer<typeof end>) => ({
      type,
      id,
      expected: version === null ? null : strip(version),
    });
    return parse(transaction, {
      retryKey,
      origin,
      operations: rows.map(row => {
        const { id, type } = row;
        const common = { type, id, version: definition(type).version };
        if (row.action === 'remove')
          return { ...common, remove: true, expected: strip(row.version) };
        if (row.action === 'create') return { ...common, values: row.values };
        return { ...common, values: row.values, expected: strip(row.version) };
      }),
      ...(relationships
        ? {
            relationships: relationships.map(item => ({
              ...item,
              from: ref(item.from),
              to: ref(item.to),
              version: definition(item.type).version,
            })),
          }
        : {}),
    });
  };
  return {
    rows,
    plan,
    share: relationships?.some(item => item.action === 'link') ?? false,
  };
}
