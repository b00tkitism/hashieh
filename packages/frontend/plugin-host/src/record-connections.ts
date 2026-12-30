import {
  connectionApply,
  type ConnectionProfile,
  type ConnectionReply,
  connectionReply,
  type ConnectionRequest,
  connectionRequest,
  type ConnectionStep,
  connectionStep,
  progressPage,
  receiptPage,
  type ResolutionStep,
  resolutionStep,
} from '@affine/realtime/record-connection';
import {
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
import { openReviewScope } from './record-bulk-scope';
import type { RecordConnectionProposal } from './record-connections-review';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const mutation = z.object({ type: recordKey, step: connectionStep }).strict();
const checkpoints = progressPage.extend({
  type: recordKey,
  first: progressPage.shape.first.default(25),
});
const decision = resolutionStep.extend({ type: recordKey });
const receipts = receiptPage.extend({
  type: recordKey,
  first: receiptPage.shape.first.default(25),
});
type Options = z.input<typeof options>;
type Result = ConnectionReply['result'];
type Review = Extract<Result, { status: 'review' }>;
type Lease = Awaited<
  ReturnType<ReturnType<typeof recordEnrollment>['connect']>
>;

function sameScope(
  a: Pick<
    ConnectionProfile,
    'receive' | 'send' | 'expiresAt' | 'sync' | 'recordScope'
  >,
  b: ConnectionProfile
) {
  return (
    a.expiresAt === b.expiresAt &&
    a.recordScope === b.recordScope &&
    a.sync?.receive.join(',') === b.sync?.receive.join(',') &&
    a.sync?.send.join(',') === b.sync?.send.join(',') &&
    a.receive.join(',') === b.receive.join(',') &&
    a.send.join(',') === b.send.join(',')
  );
}
function matches(a: ConnectionProfile, b: ConnectionProfile) {
  return (
    a.mapped === b.mapped &&
    a.id === b.id &&
    a.service === b.service &&
    a.account === b.account &&
    a.origin === b.origin &&
    sameScope(a, b)
  );
}
function usable(spec: RecordType, profile: ConnectionProfile) {
  const { receive, send, origin } = profile;
  const creates = !profile.sync || profile.sync.receive.includes('create');
  return (
    (!profile.recordScope || !!spec.scope) &&
    (!profile.sync || !!(receive.length && send.length)) &&
    !!(receive.length || send.length) &&
    !!send.length === !!origin &&
    (!creates ||
      !receive.length ||
      !spec.fields.some(
        field => field.required && !receive.includes(field.key)
      )) &&
    [...receive, ...send].every(key =>
      spec.fields.some(
        field =>
          field.key === key &&
          field.kind !== 'attachment' &&
          field.kind !== 'reference'
      )
    )
  );
}

function proposal(
  spec: RecordType,
  step: ConnectionStep,
  { before, after }: Review
): RecordConnectionProposal {
  const { action, id } = step;
  if (
    after.id !== id ||
    (action === 'link'
      ? before !== null
      : !before ||
        before.id !== id ||
        before.revision !== step.revision ||
        before.service !== after.service ||
        before.account !== after.account) ||
    (action === 'revoke'
      ? !before || before.state === 'revoked' || !matches(before, after)
      : !usable(spec, after) || !sameScope(step, after))
  )
    throw unavailable();
  return { kind: 'record-connection', action, type: spec.type, before, after };
}

export function recordConnections(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  confirm?: ConfirmChange
) {
  function open(
    ws: WorkspaceInfo,
    step?: ConnectionStep,
    managed?: 'progress' | ResolutionStep
  ) {
    const resolving = typeof managed === 'object' ? managed : undefined;
    const grants = step?.action === 'revoke' ? undefined : step;
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        'records.manage',
        'records.connections',
        ...(grants?.sync || managed ? ['records.sync' as const] : []),
        ...(grants?.receive.length || resolving?.accept === 'remote'
          ? ['records.write' as const]
          : []),
        ...(resolving?.deletedLocally ||
        grants?.sync?.receive.includes('delete') ||
        (resolving?.accept === 'remote' && resolving.change === 'delete')
          ? ['records.delete' as const]
          : []),
        ...(grants?.send.length || resolving?.accept === 'local'
          ? ['records.export' as const]
          : []),
      ],
      !!step || !!resolving
    );
    if (active.session.core.local) {
      active.close();
      throw unavailable();
    }
    return active;
  }
  function verify(
    session: AccessSession,
    spec: RecordType,
    connected: Lease,
    raw: unknown
  ) {
    session.validate();
    const reply = connectionReply.safeParse(raw);
    if (!reply.success) throw unavailable();
    enrollment.verify(session, connected, reply.data);
    const { type, version, authority, result } = reply.data;
    const expected = connected.authority;
    if (
      type !== spec.type ||
      version !== spec.version ||
      authority.leaseId !== expected.leaseId ||
      authority.enrollmentId !== expected.enrollmentId ||
      authority.policyVersion !== expected.policyVersion
    )
      throw denied();
    if (result.status === 'error')
      throw new PluginError(result.code, 'Service connection unavailable');
    return result;
  }

  async function read(
    ws: WorkspaceInfo,
    spec: RecordType,
    task: ConnectionRequest['task'],
    opts: Options
  ) {
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const active = open(
      ws,
      undefined,
      task.action === 'connection-progress' ? 'progress' : undefined
    );
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const connected = await enrollment.connect(session, spec);
      const request = parse(connectionRequest, {
        ...connected,
        type: spec.type,
        version: spec.version,
        task,
      });
      const raw = await session.request(pending =>
        session.core.access.recordConnection(request, pending)
      );
      active.check();
      return verify(session, spec, connected, raw);
    } finally {
      forget();
      active.close();
    }
  }

  return {
    async available(ws: WorkspaceInfo, type: string, opts: Options = {}) {
      const spec = definition(parse(recordKey, type));
      const result = await read(
        ws,
        spec,
        { action: 'connection-available' },
        opts
      );
      if (
        result.status !== 'available' ||
        result.profiles.some(profile => !usable(spec, profile)) ||
        new Set(result.profiles.map(profile => profile.id)).size !==
          result.profiles.length
      )
        throw unavailable();
      return result.profiles;
    },
    async list(ws: WorkspaceInfo, type: string, opts: Options = {}) {
      const spec = definition(parse(recordKey, type));
      const result = await read(ws, spec, { action: 'connection-list' }, opts);
      if (
        result.status !== 'list' ||
        result.items.some(
          value => value.state === 'active' && !usable(spec, value)
        ) ||
        new Set(result.items.map(value => value.id)).size !==
          result.items.length
      )
        throw unavailable();
      return result.items;
    },
    async receipts(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...page } = parse(receipts, input);
      const result = await read(
        ws,
        definition(type),
        { action: 'connection-receipts', ...page },
        opts
      );
      if (result.status !== 'receipts' || result.id !== page.id)
        throw unavailable();
      const { items, next } = result;
      if (
        items.length > page.first ||
        new Set(items.map(item => item.eventId)).size !== items.length ||
        items.some(
          ({ sequence }, i) =>
            sequence >= (i ? items[i - 1].sequence : (page.before ?? Infinity))
        ) ||
        (next !== undefined &&
          (items.length !== page.first || next !== items.at(-1)?.sequence))
      )
        throw unavailable();
      return { items, ...(next !== undefined ? { next } : {}) };
    },
    async progress(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...page } = parse(checkpoints, input);
      const result = await read(
        ws,
        definition(type),
        { action: 'connection-progress', ...page },
        opts
      );
      if (result.status !== 'progress' || result.id !== page.id)
        throw unavailable();
      const { items, next } = result;
      if (
        items.length > page.first ||
        new Set(items.map(item => item.externalId)).size !== items.length ||
        items.some(
          ({ record, state, incoming }, i) =>
            record <= (i ? items[i - 1].record : (page.after ?? '')) ||
            (state === 'conflict') !== !!incoming
        ) ||
        (next !== undefined &&
          (items.length !== page.first || next !== items.at(-1)?.record))
      )
        throw unavailable();
      return { items, ...(next !== undefined ? { next } : {}) };
    },
    async reconcile(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, ...step } = parse(decision, input);
      const { signal } = parse(options, opts);
      signal?.throwIfAborted();
      const spec = definition(type),
        fields = { type, version: spec.version };
      const active = open(ws, undefined, step);
      const { session } = active;
      const forget = active.cancelWith(signal);
      const matchesStep = (value: ResolutionStep) =>
        value.id === step.id &&
        value.token === step.token &&
        value.record === step.record &&
        value.change === step.change &&
        value.deletedLocally === step.deletedLocally &&
        value.accept === step.accept;
      try {
        await active.watch();
        const connected = await enrollment.connect(session, spec);
        const plan = parse(connectionRequest, {
          ...connected,
          ...fields,
          task: { action: 'connection-reconcile-plan', step },
        });
        const start = performance.now(),
          wall = Date.now();
        const raw = await session.request(pending =>
          session.core.access.recordConnection(plan, pending)
        );
        const result = verify(session, spec, connected, raw);
        active.check();
        if (result.status !== 'resolve' || !matchesStep(result.decision))
          throw unavailable();
        const { after, before } = result.decision;
        if (
          (step.deletedLocally &&
            (step.accept !== 'local' || Object.keys(before).length > 0)) ||
          (step.change === 'delete') !== (after === null) ||
          [before, after].some(
            values =>
              values &&
              validateRecord(spec, values).issues.some(
                issue => issue.code !== 'required'
              )
          ) ||
          (after &&
            (!Object.keys(after).length ||
              Object.keys(before).some(key => !Object.hasOwn(after, key))))
        )
          throw unavailable();
        active.validFor(
          result.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        let next: Lease | undefined;
        return await confirmedChange(access, session, confirm, async () => ({
          proposal: {
            kind: 'record-connection',
            action: 'reconcile',
            type,
            decision: result.decision,
          },
          authorize: async () => {
            next = await enrollment.connect(session, spec);
            if (
              next.authority.enrollmentId !==
                connected.authority.enrollmentId ||
              next.authority.policyVersion !== connected.authority.policyVersion
            )
              throw stale();
            active.check();
          },
          commit: async () => {
            if (!next) throw stale();
            const approved = next;
            const request = parse(connectionApply, {
              ...approved,
              ...fields,
              task: { action: 'connection-reconcile-apply', step },
              review: result.review,
            });
            const answer = await session.request(pending => {
              active.check();
              signal?.throwIfAborted();
              forget();
              return session.core.access.applyRecordConnection(
                request,
                pending
              );
            });
            active.check();
            const final = verify(session, spec, approved, answer);
            if (final.status !== 'reconciled' || !matchesStep(final.step))
              throw unavailable();
            return 'reconciled' as const;
          },
        }));
      } finally {
        forget();
        active.close();
      }
    },
    async change(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, step } = structuredClone(parse(mutation, input));
      const { signal } = parse(options, opts);
      signal?.throwIfAborted();
      const spec = definition(type);
      const active = open(ws, step);
      const { session } = active;
      const forget = active.cancelWith(signal);
      try {
        await active.watch();
        const connected = await enrollment.connect(session, spec);
        const fields = { type, version: spec.version };
        const preview = parse(connectionRequest, {
          ...connected,
          ...fields,
          task: { action: 'connection-plan', step },
        });
        const start = performance.now(),
          wall = Date.now();
        const raw = await session.request(pending =>
          session.core.access.recordConnection(preview, pending)
        );
        const result = verify(session, spec, connected, raw);
        active.check();
        if (result.status !== 'review') throw unavailable();
        active.validFor(
          result.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        let next: Lease | undefined;
        return await confirmedChange(access, session, confirm, async () => ({
          proposal: proposal(spec, step, result),
          authorize: async () => {
            next = await enrollment.connect(session, spec);
            if (
              next.authority.enrollmentId !==
                connected.authority.enrollmentId ||
              next.authority.policyVersion !== connected.authority.policyVersion
            )
              throw stale();
            active.check();
          },
          commit: async () => {
            if (!next) throw stale();
            const approved = next;
            const request = parse(connectionApply, {
              ...approved,
              ...fields,
              task: { action: 'connection-apply', step },
              review: result.review,
            });
            const answer = await session.request(pending => {
              active.check();
              signal?.throwIfAborted();
              forget();
              return session.core.access.applyRecordConnection(
                request,
                pending
              );
            });
            active.check();
            const final = verify(session, spec, approved, answer);
            if (
              final.status !== 'saved' ||
              !matches(result.after, final.connection) ||
              final.connection.revision === result.before?.revision ||
              (step.action === 'revoke'
                ? final.connection.next < (result.before?.next ?? 1)
                : final.connection.next !== (result.before?.next ?? 1)) ||
              final.connection.state !==
                (step.action === 'revoke' ? 'revoked' : 'active')
            )
              throw unavailable();
            return final.connection;
          },
        }));
      } finally {
        forget();
        active.close();
      }
    },
  };
}
