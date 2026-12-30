import { attachmentField } from '@affine/realtime/record-files';
import {
  syncApply,
  syncBinding,
  syncCursor,
  syncExternalId,
  type SyncReply,
  syncReply,
  syncRequest,
  type SyncStep,
  syncStep,
} from '@affine/realtime/record-sync';
import {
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
  revisionScope,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import type { RecordSyncProposal } from './record-sync-review';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const channel = z.object({ type: recordKey, source: recordKey }).strict();
const find = z.union([
  channel.extend({ id: recordId }),
  channel.extend({ externalId: syncExternalId }),
]);
const version = z.string().min(1).max(128);
const [bind, unbind, create, update] = syncBinding.options;
const change = channel.extend({
  expected: version.nullable(),
  cursor: syncCursor,
  binding: z
    .discriminatedUnion('action', [
      bind.extend({ version }),
      unbind.extend({ version }),
      create,
      update.extend({ version }),
    ])
    .optional(),
});
type Options = z.input<typeof options>;
type Result = SyncReply['result'];
type Review = Extract<Result, { status: 'review' }>;
type Step = z.infer<typeof change>;

function reviewedStep(input: Step, point: string, row: string) {
  const revision = (token: string, prefix: string) => {
    const value = token.slice(prefix.length);
    if (!token.startsWith(prefix) || !recordId.safeParse(value).success)
      throw stale();
    return value;
  };
  const { binding, expected, cursor } = input;
  return parse(syncStep, {
    expected: expected === null ? null : revision(expected, point),
    cursor,
    binding:
      binding && 'version' in binding
        ? { ...binding, version: revision(binding.version, row) }
        : binding,
  });
}

function proposal(
  spec: RecordType,
  source: string,
  step: SyncStep,
  review: Review
) {
  const { before, origin, prior } = review;
  const { binding, cursor } = step;
  const { type } = spec;
  const change: RecordSyncProposal = {
    kind: 'record-sync',
    type,
    source,
    origin,
    prior,
    cursor,
  };
  if ((binding?.action === 'update') !== (before !== null)) throw unavailable();
  if (!binding) return change;
  const { action, id, externalId } = binding;
  change.binding = { id, externalId, unlink: action === 'unbind' };
  if (action === 'create' || action === 'update') {
    const { values } = binding;
    if (before && Object.keys(before).some(key => !Object.hasOwn(values, key)))
      throw unavailable();
    const checked = validateRecord(spec, values);
    if (checked.issues.some(issue => issue.code !== 'required'))
      throw unavailable();
    const row: NonNullable<RecordSyncProposal['row']> = {
      type,
      id,
      action,
      before: {},
      after: {},
    };
    for (const key of Object.keys(values)) {
      if (before) row.before[key] = before[key] ?? null;
      row.after[key] = checked.values[key] ?? null;
    }
    change.row = row;
  }
  return change;
}

type Prefix = { point: string; row: string };
function saved(
  result: Extract<Result, { status: 'saved' }>,
  step: SyncStep,
  origin: string,
  prefix: Prefix
) {
  const { point, mapping, operationId } = result;
  const { binding } = step;
  if (
    point.origin !== origin ||
    point.version === step.expected ||
    point.cursor !== step.cursor ||
    !!mapping !== !!(binding && binding.action !== 'unbind') ||
    !!operationId !== !!(binding && 'values' in binding) ||
    (mapping &&
      (mapping.externalId !== binding?.externalId ||
        mapping.id !== binding.id ||
        (binding.action === 'bind' && binding.version !== mapping.version)))
  )
    throw unavailable();
  return {
    ...result,
    point: { ...point, version: prefix.point + point.version },
    ...(mapping
      ? { mapping: { ...mapping, version: prefix.row + mapping.version } }
      : {}),
  };
}

export function recordSync(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  const syncScope = revisionScope(access, 'records.sync');
  function prefixes(session: AccessSession, connected: Connected) {
    const policy = connected.authority.policyVersion + '.';
    return { point: syncScope(session) + policy, row: scope(session) + policy };
  }
  function verify(
    session: AccessSession,
    connected: Connected,
    spec: RecordType,
    source: string,
    raw: unknown
  ) {
    session.validate();
    const reply = syncReply.safeParse(raw);
    if (!reply.success) throw unavailable();
    enrollment.verify(session, connected, reply.data);
    const { authority, type, version, result } = reply.data;
    const lease = connected.authority;
    if (
      type !== spec.type ||
      version !== spec.version ||
      source !== reply.data.source ||
      authority.leaseId !== lease.leaseId ||
      authority.enrollmentId !== lease.enrollmentId ||
      authority.policyVersion !== lease.policyVersion
    )
      throw denied();
    if (result.status === 'error')
      throw new PluginError(
        result.code,
        'Synchronization checkpoint unavailable'
      );
    return result;
  }

  function open(ws: WorkspaceInfo, step?: Step) {
    const marker = step?.binding;
    const keys =
      marker && 'values' in marker ? Object.keys(marker.values) : undefined;
    const files =
      step && keys?.some(key => attachmentField(definition(step.type), key));
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        'records.sync',
        ...(keys ? ['records.write' as const] : []),
        ...(files ? ['records.files.write' as const] : []),
      ],
      !!step
    );
    if (active.session.core.local) {
      active.close();
      throw unavailable();
    }
    return active;
  }
  async function read(
    ws: WorkspaceInfo,
    { type, source }: z.infer<typeof channel>,
    opts: Options,
    lookup?: { id: string } | { externalId: string }
  ) {
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const spec = definition(type);
    const active = open(ws);
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const connected = await enrollment.connect(session, spec);
      const prefix = prefixes(session, connected);
      const request = parse(syncRequest, {
        ...connected,
        type,
        version: spec.version,
        source,
        task: lookup ? { action: 'mapping', lookup } : { action: 'checkpoint' },
      });
      const reply = await session.request(pending =>
        session.core.access.recordSync(request, pending)
      );
      active.check();
      return {
        prefix,
        result: verify(session, connected, spec, source, reply),
      };
    } finally {
      forget();
      active.close();
    }
  }
  return {
    async checkpoint(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { prefix, result } = await read(ws, parse(channel, input), opts);
      if (result.status !== 'point') throw unavailable();
      return result.point
        ? { ...result.point, version: prefix.point + result.point.version }
        : null;
    },
    async mapping(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const { type, source, ...lookup } = parse(find, input);
      const { prefix, result } = await read(ws, { type, source }, opts, lookup);
      if (result.status !== 'mapping') throw unavailable();
      const { mapping } = result;
      if (!mapping) return null;
      if (
        'id' in lookup
          ? lookup.id !== mapping.id
          : lookup.externalId !== mapping.externalId
      )
        throw unavailable();
      return { ...mapping, version: prefix.row + mapping.version };
    },
    async advance(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const step = structuredClone(parse(change, input));
      const { signal } = parse(options, opts);
      signal?.throwIfAborted();
      const { type, source } = step;
      const spec = definition(type);
      const active = open(ws, step);
      const { session } = active;
      const forget = active.cancelWith(signal);
      try {
        await active.watch();
        const connected = await enrollment.connect(session, spec);
        const prefix = prefixes(session, connected);
        const plan = reviewedStep(step, prefix.point, prefix.row);
        const fields = { type, version: spec.version, source };
        const preview = parse(syncRequest, {
          ...connected,
          ...fields,
          task: { action: 'sync-plan', step: plan },
        });
        const start = performance.now(),
          wall = Date.now();
        const raw = await session.request(pending =>
          session.core.access.recordSync(preview, pending)
        );
        const result = verify(session, connected, spec, source, raw);
        active.check();
        if (result.status === 'conflict' || result.status === 'invalid')
          return result;
        if (result.status !== 'review') throw unavailable();
        active.validFor(
          result.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        let next: Connected | undefined;
        return await confirmedChange(access, session, confirm, async () => ({
          proposal: proposal(spec, source, plan, result),
          authorize: async () => {
            next = await enrollment.connect(session, spec);
            const current = prefixes(session, next);
            if (
              current.point !== prefix.point ||
              current.row !== prefix.row ||
              next.authority.enrollmentId !== connected.authority.enrollmentId
            )
              throw stale();
            active.check();
          },
          commit: async () => {
            if (!next) throw stale();
            const approved = next;
            const request = parse(syncApply, {
              ...approved,
              ...fields,
              task: { action: 'sync-apply', step: plan, origin: result.origin },
              review: result.review,
            });
            const answer = await session.request(pending => {
              active.check();
              signal?.throwIfAborted();
              forget();
              return session.core.access.applyRecordSync(request, pending);
            });
            active.check();
            const final = verify(session, approved, spec, source, answer);
            if (final.status === 'conflict' || final.status === 'invalid')
              return final;
            if (final.status !== 'saved') throw unavailable();
            return saved(final, plan, result.origin, prefix);
          },
        }));
      } finally {
        forget();
        active.close();
      }
    },
  };
}
