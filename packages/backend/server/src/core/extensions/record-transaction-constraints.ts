import type { RecordTransaction } from '@affine/realtime/record-commit';
import type {
  RecordIssue,
  RecordRequest,
  RecordResult,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { limit, type RecordRights, unavailable } from './permissions';
import { quotaOf } from './record-quota';
import { scopeOf } from './record-store';

type Scope = Pick<RecordRequest, 'workspaceId' | 'extensionId' | 'type'>;
type Keys = { key: string; value: string }[];

export async function inspectUnique(
  tx: Transaction,
  req: Scope,
  id: string,
  keys: Keys
): Promise<RecordIssue[]> {
  if (!keys.length) return [];
  const inUse = await tx.$queryRaw<{ field_id: string }[]>`
    SELECT field_id FROM extension_record_unique
    WHERE ${scopeOf(req)} AND record_id<>${id}::uuid
      AND (field_id,value) IN (${Prisma.join(keys.map(k => Prisma.sql`(${k.key},${k.value})`))})
    ORDER BY field_id`;
  return inUse.map(item => ({ field: item.field_id, code: 'duplicate' }));
}
export async function storeUnique(
  tx: Transaction,
  req: Scope,
  id: string,
  keys: Keys
) {
  if (!keys.length) return;
  const { workspaceId: w, extensionId: e, type: t } = req;
  await tx.$executeRaw`INSERT INTO extension_record_unique(workspace_id,extension_id,type_id,record_id,field_id,value)
    VALUES ${Prisma.join(keys.map(k => Prisma.sql`(${w},${e},${t},${id}::uuid,${k.key},${k.value})`))}`;
}

type Write = {
  id: string;
  keys: Keys;
  creating: boolean;
  bytes: bigint;
  delta: number;
};
export type DeferConstraints = (write: Write) => void;
type Change = Write & { index: number };

// All calls share the exclusive enrollment lock and one rollback savepoint.
// Only defer a constraint when two operations can affect the same type.
// Preserve unchanged unique values. Edits release changed keys and deletes
// release by cascade. Rebuild only the affected keys before publication.
export class TransactionConstraints {
  private readonly changed = new Map<string, Change[]>();
  constructor(private readonly plan: RecordTransaction) {}

  at(index: number): DeferConstraints | undefined {
    const { operations } = this.plan;
    const { type } = operations[index];
    if (!operations.some((item, i) => i !== index && item.type === type))
      return;
    return write => {
      const changes = this.changed.get(type) ?? [];
      changes.push({ ...write, index });
      this.changed.set(type, changes);
    };
  }
  async finish(
    tx: Transaction,
    rights: RecordRights
  ): Promise<{ index: number; error: RecordResult } | undefined> {
    const limits = quotaOf(rights);
    for (const [type, changes] of this.changed) {
      const req = { ...rights.identity, type };
      const created = changes.filter(c => c.creating);
      const growth = changes.filter(c => c.delta > 0);
      if (created.length || growth.length) {
        const scope = scopeOf(req);
        const [usage] = await tx.$queryRaw<{ rows: bigint; bytes: bigint }[]>`
          SELECT size_bytes AS bytes,
            (SELECT count(*) FROM extension_records WHERE ${scope}) AS rows
          FROM extension_record_types WHERE ${scope}`;
        if (!usage) return { index: changes[0].index, error: unavailable };
        if (created.length && usage.rows > BigInt(limits.rows)) {
          const excess = Number(usage.rows) - limits.rows;
          return {
            index: created[Math.max(0, created.length - excess)].index,
            error: limit,
          };
        }
        // Lowered allocations allow a net reduction without a new row.
        if (
          usage.bytes > BigInt(limits.rowBytes) &&
          (created.length || usage.bytes > changes[0].bytes)
        )
          return { index: (growth.at(-1) ?? created[0]).index, error: limit };
      }
      for (const { id, index, keys } of changes) {
        const issues = await inspectUnique(tx, req, id, keys);
        if (issues.length)
          return { index, error: { status: 'invalid', issues } };
        await storeUnique(tx, req, id, keys);
      }
    }
    return;
  }
}
