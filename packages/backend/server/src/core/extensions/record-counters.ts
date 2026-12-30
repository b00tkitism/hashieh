import { createHash } from 'node:crypto';

import type { RecordData, RecordRequest } from '@affine/realtime/records';

import type { Transaction } from './authority';
import type { RecordRights } from './permissions';
import { scopeOf } from './record-store';

export type Allocation = {
  scope: string;
  revision: string;
  numbers: Record<string, number>;
  retry?: string;
};

// A direct retry is scoped to the same immutable proposal, actor, app release,
// native generation and grant. The lease may have changed on reconnect.
// G14 mutations use the existing transaction receipt instead.
function fingerprint(req: RecordRequest, rights: RecordRights) {
  if (req.task.action !== 'save' || req.task.patch.expected) return;
  const { id, values } = req.task.patch;
  return createHash('sha256')
    .update(
      JSON.stringify([
        req.workspaceId,
        req.extensionId,
        req.type,
        req.version,
        id,
        req.accountId,
        req.packageDigest,
        req.authority.enrollmentId,
        req.authority.policyVersion,
        String(rights.access.generation),
        Object.keys(values)
          .sort()
          .map(key => [key, values[key]]),
      ])
    )
    .digest('hex');
}

export function retriesCreate(
  req: RecordRequest,
  rights: RecordRights,
  before: RecordData
) {
  const issued = rights.access.scopes?.original(req.type, before.id);
  return (
    issued?.retry &&
    issued.revision === before.version &&
    issued.scope === rights.scopeKey(before.id) &&
    issued.retry === fingerprint(req, rights)
  );
}

// The type and its enrollment are locked by the caller. Make no changes until
// the row passes uniqueness checks. There are no independent sequence calls.
export async function planCounters(
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  row: RecordData,
  direct: boolean
) {
  const specs = rights.schema.scope?.counters;
  if (!specs) return;
  const key = rights.scopeKey(row.id);
  if (!key) throw new Error('Missing allocation scope');
  const current = await tx.$queryRaw<{ counter_key: string; issued: bigint }[]>`
    SELECT counter_key, issued FROM extension_scope_counters
    WHERE ${scopeOf(req)} AND scope_key=${key} FOR UPDATE`;
  const numbers: Record<string, number> = {};
  for (const spec of specs) {
    const n =
      1 + Number(current.find(h => h.counter_key === spec.key)?.issued ?? 0n);
    if (n > (spec.maximum ?? 1_000_000)) return null;
    numbers[spec.key] = n;
  }
  return {
    scope: key,
    revision: row.version,
    numbers,
    ...(direct && { retry: fingerprint(req, rights) }),
  };
}

export async function persistCounters(
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  row: RecordData,
  allocation: Allocation
) {
  const { workspaceId: w, extensionId: e, type: t } = req;
  const { scope, numbers } = allocation;
  for (const [key, n] of Object.entries(numbers)) {
    const changed = await tx.$executeRaw`
      INSERT INTO extension_scope_counters (workspace_id,extension_id,type_id,scope_key,counter_key,issued)
      VALUES (${w},${e},${t},${scope},${key},${n})
      ON CONFLICT(workspace_id,extension_id,type_id,scope_key,counter_key) DO UPDATE
      SET issued=EXCLUDED.issued WHERE extension_scope_counters.issued+1=EXCLUDED.issued`;
    if (changed !== 1) throw new Error('Invalid allocation advance');
  }
  const changed =
    await tx.$executeRaw`UPDATE extension_records SET counter_assignment=${JSON.stringify(allocation)}::jsonb
    WHERE ${scopeOf(req)} AND record_id=${row.id}::uuid AND revision=${row.version}::uuid AND counter_assignment IS NULL`;
  if (changed !== 1 || !rights.access.scopes)
    throw new Error('Missing allocation row');
  rights.access.scopes.assign(t, row.id, allocation);
}
