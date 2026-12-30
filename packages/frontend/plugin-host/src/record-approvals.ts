import {
  approvalApply,
  type ApprovalChange,
  approvalChange,
  type ApprovalDetails,
  approvalPage,
  approvalReply,
  type ApprovalRequest,
  approvalRequest,
  type ApprovalSummary,
  approvalUpdate,
} from '@affine/realtime/record-approval';
import {
  recordId,
  recordIdentity,
  recordKey,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { activeMember } from './people-picker';
import type { ApprovalProposal } from './record-approvals-review';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  ...approvalPage.shape,
  first: approvalPage.shape.first.optional(),
});
const key = z.object({ id: recordId, type: recordKey }).strict();
const reference = key.extend({ revision: recordId });
const action = reference.extend({
  reason: z.string().min(1).max(512).optional(),
});
const vote = action.extend({ decision: z.enum(['approve', 'reject']) });
const draft = z
  .object({
    reviewers: z.array(recordIdentity.shape.accountId).min(1).max(8),
    required: z.union([
      z.literal('one'),
      z.literal('all'),
      z.number().int().min(1).max(8),
    ]),
    expiresAt: z.number().int().positive(),
    updates: z
      .array(
        approvalUpdate.extend({
          version: z.string().min(1).max(128).nullable(),
        })
      )
      .min(1)
      .max(8),
  })
  .strict();
const submit = key.extend({ draft });
const revise = reference.extend({ draft });
type Options = z.input<typeof options>;
type Page = z.input<typeof page>;
type Proposal =
  | { kind: 'submit'; id: string; draft: z.infer<typeof draft> }
  | {
      kind: 'revise';
      id: string;
      revision: string;
      draft: z.infer<typeof draft>;
    }
  | {
      kind: 'approve' | 'reject' | 'cancel' | 'withdraw';
      id: string;
      revision: string;
      reason?: string;
    };

function makeChange(input: Proposal, prefix: string) {
  if (!('draft' in input)) return parse(approvalChange, input);
  const { required, reviewers, updates } = input.draft;
  const count =
    required === 'all' ? reviewers.length : required === 'one' ? 1 : required;
  return parse(approvalChange, {
    ...input,
    draft: {
      ...input.draft,
      required: count,
      updates: updates.map(update => {
        if (update.version === null) return update;
        if (!update.version.startsWith(prefix)) throw stale();
        return { ...update, version: update.version.slice(prefix.length) };
      }),
    },
  });
}

function verifyParticipant(
  summary: ApprovalSummary,
  spec: RecordType,
  actor: string,
  id?: string
) {
  if (
    summary.type !== spec.type ||
    (id !== undefined && summary.id !== id) ||
    (summary.requester !== actor && !summary.reviewers.includes(actor)) ||
    summary.reviewers.includes(summary.requester) ||
    summary.required > summary.reviewers.length ||
    (summary.state === 'applied') !== !!summary.operationId
  )
    throw denied();
}

function reviewRows(
  spec: RecordType,
  details: ApprovalDetails
): ApprovalProposal['rows'] {
  if (
    (details.state === 'pending') !== !!details.updates.length ||
    details.decisions.some(event => !details.reviewers.includes(event.reviewer))
  )
    throw unavailable();
  return details.updates.map(({ id, before, values, version }) => {
    if (version === null && (!spec.scope || Object.keys(before).length))
      throw unavailable();
    if (Object.keys(before).some(key => !Object.hasOwn(values, key)))
      throw unavailable();
    const checked = validateRecord(spec, values);
    if (checked.issues.some(issue => issue.code !== 'required'))
      throw unavailable();
    const row: ApprovalProposal['rows'][number] = {
      type: spec.type,
      id,
      action: version === null ? 'create' : 'update',
      before: {},
      after: {},
    };
    for (const key of Object.keys(values)) {
      const field = spec.fields.find(f => f.key === key);
      if (!field || field.kind === 'attachment' || field.kind === 'reference')
        throw unavailable();
      row.before[key] = before[key] ?? null;
      row.after[key] = checked.values[key] ?? null;
    }
    return row;
  });
}

function verifyPlan(
  spec: RecordType,
  actor: string,
  change: ApprovalChange,
  details: ApprovalDetails
) {
  verifyParticipant(details, spec, actor, change.id);
  if (details.state !== 'pending') throw stale();
  if (change.kind === 'submit' || change.kind === 'revise') {
    const { draft } = change;
    if (
      actor !== details.requester ||
      details.required !== draft.required ||
      details.expiresAt !== draft.expiresAt ||
      JSON.stringify(details.reviewers) !== JSON.stringify(draft.reviewers) ||
      details.updates.length !== draft.updates.length ||
      details.decisions.length ||
      details.updates.some(({ id, version, values }, i) => {
        const proposed = draft.updates[i];
        return (
          proposed.id !== id ||
          proposed.version !== version ||
          Object.keys(values).length !== Object.keys(proposed.values).length ||
          Object.keys(values).some(
            key =>
              JSON.stringify(values[key]) !==
              JSON.stringify(proposed.values[key])
          )
        );
      })
    )
      throw unavailable();
  } else if (
    change.revision !== details.revision ||
    (change.kind === 'cancel') !== (actor === details.requester)
  )
    throw denied();
}

async function people(session: AccessSession, request: ApprovalSummary) {
  const [requester, ...reviewers] = await Promise.all(
    [request.requester, ...request.reviewers].map(async id => {
      const member = await activeMember(session, id);
      if (!member) throw stale();
      return { id, name: member.name };
    })
  );
  return { requester, reviewers };
}

export function recordApprovals(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  type Result = ReturnType<typeof verify>;
  type Opened = ReturnType<typeof open>;
  const prefix = (session: AccessSession, connected: Connected) =>
    scope(session) + connected.authority.policyVersion + '.';
  function open(ws: WorkspaceInfo, write: boolean) {
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'members.read',
        'records.read',
        'records.approve',
        ...(write ? ['records.write' as const] : []),
      ],
      write
    );
    if (active.session.core.local) {
      active.close();
      throw unavailable();
    }
    return active;
  }
  function verify(
    active: Opened,
    connected: Connected,
    spec: RecordType,
    raw: unknown
  ) {
    active.check();
    const reply = approvalReply.safeParse(raw);
    if (!reply.success) throw unavailable();
    enrollment.verify(active.session, connected, reply.data);
    const { type, version, authority, result } = reply.data;
    const lease = connected.authority;
    if (
      type !== spec.type ||
      version !== spec.version ||
      authority.leaseId !== lease.leaseId ||
      authority.enrollmentId !== lease.enrollmentId ||
      authority.policyVersion !== lease.policyVersion
    )
      throw denied();
    if (result.status === 'error')
      throw new PluginError(result.code, 'Record approval unavailable');
    return result;
  }

  async function send(
    active: Opened,
    connected: Connected,
    spec: RecordType,
    task: ApprovalRequest['task']
  ) {
    const request = parse(approvalRequest, {
      ...connected,
      type: spec.type,
      version: spec.version,
      task,
    });
    const { session } = active;
    const response = await session.request(signal =>
      session.core.access.recordApproval(request, signal)
    );
    return verify(active, connected, spec, response);
  }

  async function read<T>(
    ws: WorkspaceInfo,
    type: string,
    task: ApprovalRequest['task'],
    opts: Options,
    release: (
      result: Result,
      spec: RecordType,
      actor: string,
      prefix: string
    ) => T
  ) {
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const spec = definition(type);
    const active = open(ws, false);
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const connected = await enrollment.connect(active.session, spec);
      const result = await send(active, connected, spec, task);
      return release(
        result,
        spec,
        connected.accountId,
        prefix(active.session, connected)
      );
    } finally {
      forget();
      active.close();
    }
  }

  async function mutate(
    ws: WorkspaceInfo,
    type: string,
    input: Proposal,
    opts: Options
  ) {
    const step = structuredClone(input);
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const spec = definition(type);
    const active = open(ws, 'draft' in step);
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const connected = await enrollment.connect(session, spec);
      const base = prefix(session, connected);
      const change = makeChange(step, base);
      const start = performance.now(),
        wall = Date.now();
      const result = await send(active, connected, spec, {
        action: 'approval-plan',
        change,
      });
      if (result.status !== 'review') throw unavailable();
      active.validFor(
        result.validFor - Math.max(performance.now() - start, Date.now() - wall)
      );
      const { request } = result;
      verifyPlan(spec, connected.accountId, change, request);
      const rows = reviewRows(spec, request);
      const names = await people(session, request);
      active.check();
      const proposal: ApprovalProposal = {
        kind: 'record-approval',
        action: change.kind,
        type,
        id: request.id,
        revision: request.revision,
        ...names,
        required: request.required,
        expiresAt: request.expiresAt,
        rows,
        ...('reason' in change && change.reason
          ? { reason: change.reason }
          : {}),
      };
      let next: Connected | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal,
        authorize: async () => {
          if (
            JSON.stringify(await people(session, request)) !==
            JSON.stringify(names)
          )
            throw stale();
          next = await enrollment.connect(session, spec);
          if (
            prefix(session, next) !== base ||
            next.authority.enrollmentId !== connected.authority.enrollmentId
          )
            throw stale();
          active.check();
        },
        commit: async () => {
          if (!next) throw stale();
          const approved = next;
          const apply = parse(approvalApply, {
            ...approved,
            type,
            version: spec.version,
            task: {
              action: 'approval-apply',
              change,
              revision: request.revision,
            },
            review: result.review,
          });
          const response = await session.request(pending => {
            active.check();
            signal?.throwIfAborted();
            forget();
            return session.core.access.applyRecordApproval(apply, pending);
          });
          const saved = verify(active, approved, spec, response);
          if (saved.status !== 'saved') throw unavailable();
          const final = saved.request;
          verifyParticipant(final, spec, approved.accountId, request.id);
          if (
            final.revision !== request.revision ||
            final.requester !== request.requester ||
            final.required !== request.required ||
            final.expiresAt !== request.expiresAt ||
            JSON.stringify(final.reviewers) !==
              JSON.stringify(request.reviewers)
          )
            throw unavailable();
          return final;
        },
      }));
    } finally {
      forget();
      active.close();
    }
  }

  return {
    async submit(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...change } = parse(submit, input);
      return await mutate(ws, type, { kind: 'submit', ...change }, opts);
    },
    async revise(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...change } = parse(revise, input);
      return await mutate(ws, type, { kind: 'revise', ...change }, opts);
    },
    async decide(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, decision, ...change } = parse(vote, input);
      return await mutate(ws, type, { kind: decision, ...change }, opts);
    },
    async withdraw(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...change } = parse(action, input);
      return await mutate(ws, type, { kind: 'withdraw', ...change }, opts);
    },
    async cancel(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...change } = parse(action, input);
      return await mutate(ws, type, { kind: 'cancel', ...change }, opts);
    },
    async get(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, id } = parse(key, input);
      return await read(
        ws,
        type,
        { action: 'approval-get', id },
        opts,
        (result, spec, actor, base) => {
          if (result.status !== 'details') throw unavailable();
          const { request } = result;
          verifyParticipant(request, spec, actor, id);
          reviewRows(spec, request);
          return {
            ...request,
            updates: request.updates.map(item => ({
              ...item,
              version: item.version === null ? null : base + item.version,
            })),
          };
        }
      );
    },
    async pending(ws: WorkspaceInfo, type: string, opts: Page = {}) {
      const { first = 16, after, signal } = parse(page, opts);
      return await read(
        ws,
        parse(recordKey, type),
        { action: 'approval-pending', first, after },
        { signal },
        (result, spec, actor) => {
          if (
            result.status !== 'pending' ||
            result.items.length > first ||
            (result.next &&
              (result.items.length !== first ||
                result.next !== result.items.at(-1)?.id))
          )
            throw unavailable();
          let last = after ?? '';
          for (const entry of result.items) {
            if (entry.id <= last || entry.state !== 'pending')
              throw unavailable();
            verifyParticipant(entry, spec, actor);
            last = entry.id;
          }
          return {
            items: result.items,
            ...(result.next ? { next: result.next } : {}),
          };
        }
      );
    },
    async updates(ws: WorkspaceInfo, type: string, opts: Page = {}) {
      const { first = 16, after, signal } = parse(page, opts);
      return await read(
        ws,
        parse(recordKey, type),
        { action: 'approval-updates', first, after },
        { signal },
        result => {
          if (
            result.status !== 'updates' ||
            result.items.length > first ||
            (result.next &&
              (result.items.length !== first ||
                result.next !== result.items.at(-1)?.eventId))
          )
            throw unavailable();
          const seen = new Set(after ? [after] : []);
          for (const item of result.items) {
            if (item.type !== type || seen.has(item.eventId))
              throw unavailable();
            seen.add(item.eventId);
          }
          return {
            items: result.items,
            ...(result.next ? { next: result.next } : {}),
          };
        }
      );
    },
  };
}
