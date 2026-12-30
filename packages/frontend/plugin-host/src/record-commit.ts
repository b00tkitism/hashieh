import {
  commitApply,
  type CommitOutcome,
  type CommitReply,
  commitReply,
  commitRequest,
  createRetryKey,
  edgeChangeOf,
  type RecordTransaction,
  retryKey,
} from '@affine/realtime/record-commit';
import { attachmentField } from '@affine/realtime/record-files';
import {
  type RecordCell,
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
import type { RecordBulkProposal } from './record-bulk-review';
import { openReviewScope } from './record-bulk-scope';
import { commitInput } from './record-commit-data';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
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
    ...(plan.relationships
      ? {
          relationships: plan.relationships.map(item => ({
            type: item.type,
            change: edgeChangeOf(item),
          })),
        }
      : {}),
    rows: plan.operations.map((item, index) => {
      const prior = result.before[index];
      const spec = schema(item.type);
      if ('remove' in item) {
        if (!prior || validateRecord(spec, prior).issues.length)
          throw unavailable();
        return {
          type: item.type,
          id: item.id,
          action: 'remove',
          before: prior,
          after: {},
        };
      }
      if (
        !!item.expected !== (prior !== null) ||
        (prior && Object.keys(prior).some(k => !Object.hasOwn(item.values, k)))
      )
        throw unavailable();
      const before: Record<string, RecordCell | null> = {},
        after: Record<string, RecordCell | null> = {};
      const checked = validateRecord(spec, item.values);
      if (checked.issues.some(i => i.code !== 'required')) throw unavailable();
      for (const field of Object.keys(item.values)) {
        if (prior) before[field] = prior[field] ?? null;
        after[field] = checked.values[field] ?? null;
      }
      return {
        type: item.type,
        id: item.id,
        action: !item.expected
          ? 'create'
          : spec.hierarchy && Object.hasOwn(item.values, spec.hierarchy.parent)
            ? 'move'
            : 'update',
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
    if (
      plan &&
      result.index >= plan.operations.length + (plan.relationships?.length ?? 0)
    )
      throw unavailable();
    return result;
  }
  if (
    plan &&
    (result.items.length !== plan.operations.length ||
      (result.relationships?.length ?? 0) !==
        (plan.relationships?.length ?? 0) ||
      result.relationships?.some((edge, index) => {
        const proposed = plan.relationships?.[index];
        return (
          !proposed ||
          edge.type !== proposed.type ||
          edge.action !== proposed.action ||
          (proposed.action === 'unlink' && edge.id !== proposed.id)
        );
      }) ||
      result.items.some((r, i) => {
        const input = plan.operations[i];
        return (
          input.type !== r.type ||
          input.id !== r.id ||
          ('remove' in input
            ? !r.removed || !r.changed || input.expected !== r.version
            : !!r.removed)
        );
      }))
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
        if (result.status === 'committed') {
          for (const row of result.items)
            if (row.removed) {
              access.check('records.delete');
              if (
                definition(row.type).fields.some(f => f.kind === 'attachment')
              )
                access.check('records.files.write');
            }
          if (result.relationships?.some(item => item.action === 'link'))
            access.check('records.share');
        }
        return outcome(result, prefix(session, connected));
      } finally {
        session.dispose();
      }
    },
    async commit(ws: WorkspaceInfo, input: unknown, opts: Args = {}) {
      const {
        rows,
        plan: makePlan,
        share,
      } = commitInput(input, definition, ws.id);
      const { signal } = parse(options, opts);
      const files = rows.some(row =>
        row.action === 'remove'
          ? definition(row.type).fields.some(f => f.kind === 'attachment')
          : Object.keys(row.values).some(k =>
              attachmentField(definition(row.type), k)
            )
      );
      const active = openReviewScope(
        access,
        ws,
        () => {},
        [
          'records.read',
          'records.write',
          ...(files ? ['records.files.write' as const] : []),
          ...(share ? ['records.share' as const] : []),
          ...(rows.some(row => row.action === 'remove')
            ? ['records.delete' as const]
            : []),
        ],
        true
      );
      const { session } = active;
      const forget = active.cancelWith(signal);
      try {
        signal?.throwIfAborted();
        if (session.core.local) throw unavailable();
        await active.watch();
        const spec = definition(rows[0].type);
        const connected = await enrollment.connect(session, spec);
        const base = prefix(session, connected);
        const plan = makePlan(base);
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
            let invalidated = () => false;
            const response = await session.request(pending => {
              active.check();
              signal?.throwIfAborted();
              // After dispatch cancellation cannot retract a database commit.
              forget();
              invalidated = active.trackReceipt();
              return session.core.access.applyRecordCommit(message, pending);
            });
            const applied = verify(session, approved, spec, response);
            if (invalidated() && applied.status !== 'error') {
              const fresh = await enrollment.connect(session, spec);
              if (prefix(session, fresh) !== base) throw stale();
              const lookup = parse(commitRequest, {
                ...fresh,
                ...fields,
                task: { action: 'receipt', retryKey: plan.retryKey },
              });
              const current = verify(
                session,
                fresh,
                spec,
                await session.request(signal =>
                  session.core.access.recordCommit(lookup, signal)
                )
              );
              if (current.status === 'error')
                return outcome(current, base, plan);
              if (
                current.status !== 'committed' ||
                applied.status !== 'committed' ||
                current.operationId !== applied.operationId
              )
                throw stale();
              return outcome(current, base, plan);
            }
            return outcome(applied, base, plan);
          },
        }));
      } finally {
        forget();
        active.close();
      }
    },
  };
}
