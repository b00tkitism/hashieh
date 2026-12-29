import {
  commitApply,
  type CommitOutcome,
  type CommitReply,
  commitReply,
  commitRequest,
  createRetryKey,
  type RecordTransaction,
  retryKey,
  transaction,
} from '@affine/realtime/record-commit';
import { attachmentField } from '@affine/realtime/record-files';
import {
  type RecordCell,
  recordId,
  recordKey,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { parseChanges } from './record-bulk-data';
import type { RecordBulkProposal } from './record-bulk-review';
import { openBulkScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const request = z
  .object({ retryKey, origin: recordId.optional(), changes: z.unknown() })
  .strict();
const key = z.object({ type: recordKey, retryKey }).strict();

type Args = z.input<typeof options>;
type Result = CommitReply['result'];
type Propose = Extract<Result, { status: 'review' }>;

function proposal(
  plan: RecordTransaction,
  result: Propose,
  schema: (type: string) => RecordType
): RecordBulkProposal {
  if (plan.operations.length !== result.before.length) throw unavailable();
  return {
    kind: 'record-bulk',
    undo: false,
    atomic: true,
    rows: plan.operations.map((item, index) => {
      const prior = result.before[index];
      if (
        !!item.expected !== (prior !== null) ||
        (prior && Object.keys(prior).some(k => !Object.hasOwn(item.values, k)))
      )
        throw unavailable();
      const before: Record<string, RecordCell | null> = {},
        after: Record<string, RecordCell | null> = {};
      const checked = validateRecord(schema(item.type), item.values);
      if (checked.issues.some(i => i.code !== 'required')) throw unavailable();
      for (const field of Object.keys(item.values)) {
        if (prior) before[field] = prior[field] ?? null;
        after[field] = checked.values[field] ?? null;
      }
      return {
        type: item.type,
        id: item.id,
        action: item.expected ? 'update' : 'create',
        before,
        after,
      };
    }),
  };
}

function outcome(
  result: Result,
  prefix: string,
  plan?: RecordTransaction
): CommitOutcome {
  if (result.status === 'error')
    throw new PluginError(
      result.code,
      'Record transaction could not be completed'
    );
  if (result.status === 'review') throw unavailable();
  if (result.status === 'rejected') {
    if (plan && result.index >= plan.operations.length) throw unavailable();
    return result;
  }
  if (
    plan &&
    (result.items.length !== plan.operations.length ||
      result.items.some(
        (r, i) =>
          plan.operations[i].type !== r.type || plan.operations[i].id !== r.id
      ))
  )
    throw unavailable();
  return {
    ...result,
    items: result.items.map(row => ({ ...row, version: prefix + row.version })),
  };
}

export function recordTransactions(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  const prefix = (session: AccessSession, connected: Connected) =>
    scope(session) + connected.authority.policyVersion + '.';
  function verify(
    session: AccessSession,
    connected: Connected,
    spec: RecordType,
    raw: unknown
  ) {
    session.validate();
    const reply = commitReply.safeParse(raw);
    if (!reply.success) throw unavailable();
    enrollment.verify(session, connected, reply.data);
    const { authority, type, version, result } = reply.data;
    if (
      type !== spec.type ||
      version !== spec.version ||
      authority.leaseId !== connected.authority.leaseId ||
      authority.policyVersion !== connected.authority.policyVersion ||
      authority.enrollmentId !== connected.authority.enrollmentId
    )
      throw denied();
    return result;
  }
  return {
    allocateRetryKey() {
      access.check('records.write');
      return createRetryKey();
    },
    async receipt(ws: WorkspaceInfo, input: unknown, opts: Args = {}) {
      const { type, retryKey } = parse(key, input);
      const spec = definition(type);
      const session = openAccess(
        access,
        ws,
        ['records.read', 'records.write'],
        parse(options, opts).signal
      );
      try {
        const connected = await enrollment.connect(session, spec);
        const request = parse(commitRequest, {
          ...connected,
          type,
          version: spec.version,
          task: { action: 'receipt', retryKey },
        });
        const reply = await session.request(signal =>
          session.core.access.recordCommit(request, signal)
        );
        const result = verify(session, connected, spec, reply);
        if (result.status === 'error' && result.code === 'not_found')
          return null;
        return outcome(result, prefix(session, connected));
      } finally {
        session.dispose();
      }
    },
    async commit(ws: WorkspaceInfo, input: unknown, opts: Args = {}) {
      const { retryKey, origin, changes } = parse(request, input);
      const { signal } = parse(options, opts);
      const rows = parseChanges(changes);
      if (rows.length > 16)
        throw new PluginError('limit', 'Use at most sixteen records');
      const files = rows.some(row =>
        Object.keys(row.values).some(k =>
          attachmentField(definition(row.type), k)
        )
      );
      const active = openBulkScope(access, ws, () => {}, {
        action: 'edit',
        files,
      });
      const { session } = active;
      const forget = active.cancelWith(signal);
      try {
        signal?.throwIfAborted();
        if (session.core.local) throw unavailable();
        await active.watch();
        const spec = definition(rows[0].type);
        const connected = await enrollment.connect(session, spec);
        const base = prefix(session, connected);
        const plan = parse(transaction, {
          retryKey,
          origin,
          operations: rows.map(row => {
            const { type, id, values } = row;
            const version = definition(type).version;
            if (row.action === 'create') return { type, version, id, values };
            if (
              !row.version.startsWith(base) ||
              !recordId.safeParse(row.version.slice(base.length)).success
            )
              throw stale();
            return {
              type,
              version,
              id,
              values,
              expected: row.version.slice(base.length),
            };
          }),
        });
        const fields = { type: spec.type, version: spec.version };
        const preview = parse(commitRequest, {
          ...connected,
          ...fields,
          task: { action: 'plan', transaction: plan },
        });
        const start = performance.now(),
          wall = Date.now();
        const raw = await session.request(signal =>
          session.core.access.recordCommit(preview, signal)
        );
        const result = verify(session, connected, spec, raw);
        active.check();
        if (result.status !== 'review') return outcome(result, base, plan);
        active.validFor(
          result.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        let next: Connected | undefined;
        return await confirmedChange(access, session, confirm, async () => ({
          proposal: proposal(plan, result, definition),
          authorize: async () => {
            next = await enrollment.connect(session, spec);
            if (prefix(session, next) !== base) throw stale();
            active.check();
          },
          commit: async () => {
            if (!next) throw stale();
            const approved = next;
            const message = parse(commitApply, {
              ...approved,
              ...fields,
              review: result.review,
              task: { action: 'commit', transaction: plan },
            });
            const response = await session.request(pending => {
              active.check();
              signal?.throwIfAborted();
              // After dispatch cancellation cannot retract a database commit.
              forget();
              return session.core.access.applyRecordCommit(message, pending);
            });
            return outcome(
              verify(session, approved, spec, response),
              base,
              plan
            );
          },
        }));
      } finally {
        forget();
        active.close();
      }
    },
  };
}
