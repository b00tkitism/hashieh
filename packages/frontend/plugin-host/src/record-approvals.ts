import {
  approvalApply,
  type ApprovalChange,
  approvalChange,
  approvalChanges,
  type ApprovalDetails,
  approvalPage,
  approvalReply,
  type ApprovalRequest,
  approvalRequest,
  type ApprovalSummary,
  approvalUpdate,
} from '@affine/realtime/record-approval';
import { edgeChangeOf } from '@affine/realtime/record-commit';
import { matchesEdge } from '@affine/realtime/record-edges';
import { attachmentField } from '@affine/realtime/record-files';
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
import { relationshipEdit } from './record-commit-data';
import type { recordEnrollment } from './record-enrollment';
import { hierarchyPatch, movePosition } from './record-hierarchy';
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
          values: approvalUpdate.shape.values.optional(),
          destination: movePosition.optional(),
        })
      )
      .max(8),
    relationships: z.array(relationshipEdit).min(1).max(8).optional(),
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

function makeChange(input: Proposal, prefix: string, spec: RecordType) {
  if (!('draft' in input)) return parse(approvalChange, input);
  const { required, reviewers, updates, relationships } = input.draft;
  const strip = (version: string | null) => {
    if (version === null) return null;
    if (!version.startsWith(prefix)) throw stale();
    return version.slice(prefix.length);
  };
  const end = (target: z.infer<typeof relationshipEdit>['from']) => ({
    type: target.type,
    id: target.id,
    expected: strip(target.version),
  });
  const count =
    required === 'all' ? reviewers.length : required === 'one' ? 1 : required;
  return parse(approvalChange, {
    ...input,
    draft: {
      ...input.draft,
      required: count,
      updates: updates.map(({ id, version, values, destination }) => {
        const placement = destination ? hierarchyPatch(spec, destination) : {};
        if (
          Object.keys(placement).some(k => values && Object.hasOwn(values, k))
        )
          throw new PluginError(
            'invalid',
            'Specify a destination or its individual fields once'
          );
        return {
          id,
          version: strip(version),
          values: { ...values, ...placement },
        };
      }),
      ...(relationships
        ? {
            relationships: relationships.map(item => ({
              ...item,
              version: spec.version,
              from: end(item.from),
              to: end(item.to),
            })),
          }
        : {}),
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

// A host must never show a partial preview. Endpoints, changed references
// and both replaced and staged files have to match the server's review.
function verifyEffects(
  spec: RecordType,
  details: ApprovalDetails,
  workspace: string
) {
  const { effects, relationships, updates } = details;
  if (details.state !== 'pending') {
    if (effects || relationships) throw unavailable();
    return;
  }
  const point = (type: string, id: string) =>
    effects?.records.find(r => r.type === type && r.id === id);
  if (!approvalChanges(spec.type, spec.version, details)) throw unavailable();
  const files = new Set<string>();
  for (const item of updates) {
    if (effects && point(spec.type, item.id)?.version !== item.version)
      throw unavailable();
    for (const key of Object.keys(item.values)) {
      const field = spec.fields.find(f => f.key === key);
      if (!field) throw unavailable();
      const before = item.before[key],
        after = item.values[key];
      if (
        !effects &&
        (field.targetType ||
          field.kind === 'attachment' ||
          (item.version !== null && key === spec.scope?.field) ||
          key === spec.hierarchy?.order)
      )
        throw unavailable();
      for (const kind of ['before', 'after'] as const) {
        const id = kind === 'before' ? before : after;
        if (typeof id !== 'string') continue;
        if (field.targetType && !point(field.targetType, id))
          throw unavailable();
        if (field.kind === 'attachment' && before !== after) {
          if (
            !effects?.files.some(
              f =>
                f.id === item.id &&
                f.field === key &&
                f.kind === kind &&
                f.file === id
            )
          )
            throw unavailable();
          files.add(id);
        }
      }
    }
  }
  const retained = (id: string) => {
    const row = point(spec.type, id);
    return row?.version && (row.inherited || updates.some(u => u.id === id));
  };
  for (const file of effects?.files ?? []) {
    if (file.kind !== 'retained') continue;
    if (
      !retained(file.id) ||
      !spec.fields.some(f => f.key === file.field && f.kind === 'attachment')
    )
      throw unavailable();
    files.add(file.file);
  }
  if (files.size !== (effects?.files.length ?? 0)) throw unavailable();
  for (const field of effects?.references ?? []) {
    const type = spec.fields.find(f => f.key === field.field)?.targetType;
    if (!retained(field.id) || !type || !point(type, field.target))
      throw unavailable();
  }
  for (const link of effects?.links ?? []) {
    const rel = spec.relationships?.find(item => item.key === link.key);
    if (
      !rel ||
      !matchesEdge(workspace, rel, link) ||
      ![link.from, link.to].some(
        end => end.type === spec.type && retained(end.id)
      ) ||
      ![link.from, link.to].every(end => point(end.type, end.id)?.version)
    )
      throw unavailable();
  }
  for (const edge of relationships ?? []) {
    const rel = spec.relationships?.find(item => item.key === edge.key);
    if (!rel || !matchesEdge(workspace, rel, edgeChangeOf(edge).value))
      throw unavailable();
    for (const end of [edge.from, edge.to])
      if (point(end.type, end.id)?.version !== end.expected)
        throw unavailable();
  }
}

function reviewRows(
  spec: RecordType,
  details: ApprovalDetails,
  workspace: string
): ApprovalProposal['rows'] {
  if (
    (details.state === 'pending') !==
      !!(details.updates.length || details.relationships?.length) ||
    details.decisions.some(event => !details.reviewers.includes(event.reviewer))
  )
    throw unavailable();
  verifyEffects(spec, details, workspace);
  return details.updates.map(({ id, before, values, version }) => {
    if (version === null && Object.keys(before).length) throw unavailable();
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
      if (!field) throw unavailable();
      if (
        version !== null &&
        (key === spec.scope?.field ||
          key === spec.hierarchy?.parent ||
          key === spec.hierarchy?.order)
      )
        row.action = 'move';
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
      JSON.stringify(details.relationships) !==
        JSON.stringify(draft.relationships) ||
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
  function open(
    ws: WorkspaceInfo,
    write: boolean,
    share = false,
    files = false
  ) {
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'members.read',
        'records.read',
        'records.approve',
        ...(write ? ['records.write' as const] : []),
        ...(share ? ['records.share' as const] : []),
        ...(files ? ['records.files.write' as const] : []),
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
    const changes = 'draft' in step ? step.draft : undefined;
    const active = open(
      ws,
      !!changes,
      changes?.relationships?.some(item => item.action === 'link'),
      changes?.updates.some(item =>
        Object.keys(item.values ?? {}).some(key => attachmentField(spec, key))
      )
    );
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const connected = await enrollment.connect(session, spec);
      const base = prefix(session, connected);
      const change = makeChange(step, base, spec);
      if (
        'draft' in change &&
        !approvalChanges(spec.type, spec.version, change.draft)
      )
        throw new PluginError(
          'invalid',
          'Check the relationship types and original record versions'
        );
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
      const rows = reviewRows(spec, request, ws.id);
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
        ...(request.effects ? { effects: request.effects } : {}),
        ...(request.relationships
          ? {
              relationships: request.relationships.map(edge => ({
                type: edge.type,
                change: edgeChangeOf(edge),
              })),
            }
          : {}),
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
          reviewRows(spec, request, ws.id);
          const { effects, relationships, updates, ...details } = request;
          return {
            ...details,
            ...(effects
              ? {
                  effects: {
                    ...effects,
                    records: effects.records.map(item => ({
                      ...item,
                      version:
                        item.version === null ? null : base + item.version,
                    })),
                  },
                }
              : {}),
            ...(relationships
              ? {
                  relationships: relationships.map(item => {
                    const ref = ({ type, id, expected }: typeof item.from) => ({
                      type,
                      id,
                      version: expected === null ? null : base + expected,
                    });
                    return {
                      type: item.type,
                      key: item.key,
                      from: ref(item.from),
                      to: ref(item.to),
                      ...(item.action === 'unlink'
                        ? { action: item.action, id: item.id }
                        : { action: item.action }),
                    };
                  }),
                }
              : {}),
            updates: updates.map(item => ({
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
