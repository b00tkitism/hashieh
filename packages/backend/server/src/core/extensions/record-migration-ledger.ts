import { createHash } from 'node:crypto';

import {
  migrationLimit,
  type MigrationPlan,
  reversesMigration,
} from '@affine/realtime/record-migration';

import type { Transaction } from './authority';
import { limit, version } from './permissions';
import type { scopeOf } from './record-store';

export const conflict = { status: 'error', code: 'conflict' } as const;
export const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

type Entry = {
  direction: 'upgrade' | 'rollback';
  from_version: number;
  to_version: number;
  from_schema: string;
  renames: unknown;
  to_schema: string;
  target_stamp: string;
};
type Scope = ReturnType<typeof scopeOf>;

/** The type lock serializes rows and attachment/view operations. The digest
 * includes each row's identity and immutable edit revision in a stable order.
 * No cursor can outlive an edit, even one that writes the old value back. */
export async function stamp(tx: Transaction, scope: Scope) {
  const [snapshot] = await tx.$queryRaw<{ total: number; stamp: string }[]>`
    SELECT count(*)::int AS total,
      encode(sha256(convert_to(COALESCE(string_agg(record_id::text || revision::text, '' ORDER BY record_id),''),'UTF8')),'hex') AS stamp
      FROM extension_records WHERE ${scope}`;
  return snapshot;
}

/** Check before changing authorization and again under the publication lock.
 * Ordinary upgrades only need the ledger. A rollback must also verify rows. */
export async function checkMigrationLedger(
  tx: Transaction,
  scope: Scope,
  plan: MigrationPlan | Pick<MigrationPlan, 'source' | 'target'>,
  sourceStamp?: string
) {
  const from = hash(plan.source),
    to = hash(plan.target);
  const history = await tx.$queryRaw<Entry[]>`
    SELECT direction,from_version,to_version,from_schema,to_schema,target_stamp,renames
    FROM extension_record_migrations WHERE ${scope} AND finished_at IS NOT NULL
    ORDER BY id DESC LIMIT ${migrationLimit}`;
  if (history.length >= migrationLimit) return limit;
  for (const entry of history)
    if (
      (entry.from_version === plan.target.version &&
        entry.from_schema !== to) ||
      (entry.to_version === plan.target.version && entry.to_schema !== to)
    )
      return version;
  if (plan.target.version < plan.source.version) {
    const prior = history[0];
    if (
      !prior ||
      prior.direction !== 'upgrade' ||
      prior.to_schema !== from ||
      prior.from_schema !== to ||
      prior.target_stamp !== (sourceStamp ?? (await stamp(tx, scope)).stamp) ||
      ('names' in plan && !reversesMigration(plan, prior.renames))
    )
      return conflict;
  }
  return { from, to };
}
