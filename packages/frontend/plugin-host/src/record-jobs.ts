import { retryKey } from '@affine/realtime/record-commit';
import {
  chainLimits,
  jobApply,
  jobBatchCreate,
  jobBatchSize,
  jobBatchUpdate,
  jobCalendar,
  type JobChange,
  jobChange,
  jobInstant,
  type JobReply,
  jobReply,
  jobRequest,
  jobSettings,
  jobStep,
  jobTrigger,
  type Schedule,
} from '@affine/realtime/record-jobs';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  first: z.number().int().min(1).max(32).optional(),
  after: recordId.optional(),
});
const runPage = page.extend({ summary: z.literal(true).optional() });
const key = z.object({ type: recordKey, id: recordId });
const token = z.string().min(1).max(128);
const target = key.extend({ revision: token });
const [lookup, insert, update, notify, request, updateEvent] = jobStep.options;
const batchUpdate = jobBatchUpdate.extend({ version: token });
const batch = key
  .extend({
    startAt: jobInstant,
    expiresAt: jobInstant,
    attempts: jobSettings.shape.attempts,
    chunkSize: jobBatchSize,
    changes: z
      .array(
        z.discriminatedUnion('action', [
          jobBatchCreate.extend({ type: recordKey }),
          batchUpdate.extend({ type: recordKey }),
        ])
      )
      .min(1)
      .max(128),
  })
  .strict()
  .refine(b => b.changes.every(item => item.type === b.type));
const previewOptions = options.extend({
  first: z.number().int().min(1).max(32).optional(),
  after: jobInstant.optional(),
});
const draft = jobSettings.extend({
  trigger: jobTrigger
    .extend({
      downstream: z
        .array(z.object({ id: recordId, revision: token }))
        .min(1)
        .max(chainLimits.fanout)
        .optional(),
    })
    .optional(),
  steps: z
    .array(
      z.discriminatedUnion('kind', [
        lookup,
        insert,
        update.extend({ version: token }),
        notify,
        request,
        updateEvent,
      ])
    )
    .max(8),
  batch: z
    .object({
      size: jobBatchSize,
      changes: z
        .array(z.discriminatedUnion('action', [jobBatchCreate, batchUpdate]))
        .min(1)
        .max(128),
    })
    .strict()
    .optional(),
});
const proposed = key.extend({ draft }).strict();
const single = proposed.refine(item => !item.draft.batch);
const required = ['records.read', 'records.jobs', 'records.manage'] as const;
type Page = z.input<typeof page>;
type Options = z.input<typeof options>;
type Result = JobReply['result'];
type Request = z.infer<typeof proposed>;
type Target = z.infer<typeof target>;
type Intent =
  | ({ kind: 'schedule' } & Request)
  | ({ kind: 'replay'; after: string | null } & Target)
  | ({
      kind:
        | 'pause'
        | 'resume'
        | 'cancel'
        | 'retry'
        | 'cancelRun'
        | 'cancelChain';
      job?: string;
    } & Target);

function version(value: string, base: string) {
  const suffix = value.slice(base.length);
  if (!value.startsWith(base) || !recordId.safeParse(suffix).success)
    throw stale();
  return suffix;
}
function proposal(input: Intent, rowBase: string, jobsBase: string): JobChange {
  const { id, kind } = input;
  if (kind !== 'schedule') {
    return parse(jobChange, {
      kind,
      id,
      revision: version(input.revision, jobsBase),
      ...(input.kind === 'replay'
        ? { after: input.after }
        : input.job
          ? { job: input.job }
          : {}),
    });
  }
  return parse(jobChange, {
    kind,
    id,
    draft: {
      ...input.draft,
      ...(input.draft.trigger?.downstream
        ? {
            trigger: {
              ...input.draft.trigger,
              downstream: input.draft.trigger.downstream.map(link => ({
                id: link.id,
                revision: version(link.revision, jobsBase),
              })),
            },
          }
        : {}),
      ...(input.draft.batch
        ? {
            batch: {
              size: input.draft.batch.size,
              changes: input.draft.batch.changes.map(item =>
                item.action === 'update'
                  ? { ...item, version: version(item.version, rowBase) }
                  : item
              ),
            },
          }
        : {}),
      steps: input.draft.steps.map(step =>
        step.kind === 'update'
          ? { ...step, version: version(step.version, rowBase) }
          : step
      ),
    },
  });
}

export function recordJobs(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  rows: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Auth = Awaited<ReturnType<typeof enrollment.connect>>;
  const scope = revisionScope(access, 'records.jobs');
  const base = (session: AccessSession, auth: Auth) =>
    scope(session) + auth.authority.policyVersion + '.';
  function reply(
    session: AccessSession,
    auth: Auth,
    spec: RecordType,
    raw: unknown
  ): Result {
    session.validate();
    const response = jobReply.safeParse(raw);
    if (!response.success) throw unavailable();
    const { type, version, authority, result } = response.data;
    enrollment.verify(session, auth, response.data);
    if (
      type !== spec.type ||
      version !== spec.version ||
      authority.leaseId !== auth.authority.leaseId ||
      authority.enrollmentId !== auth.authority.enrollmentId ||
      authority.policyVersion !== auth.authority.policyVersion
    )
      throw denied();
    if (result.status === 'error')
      throw new PluginError(
        result.code,
        'Could not complete the schedule request'
      );
    return result;
  }
  function visible(
    session: AccessSession,
    auth: Auth,
    type: string,
    schedule: Schedule,
    id?: string
  ) {
    if (
      schedule.owner !== auth.accountId ||
      schedule.type !== type ||
      (id && id !== schedule.id)
    )
      throw denied();
    return { ...schedule, revision: base(session, auth) + schedule.revision };
  }
  async function load(
    ws: WorkspaceInfo,
    type: string,
    opts: Page,
    id?: string
  ) {
    const {
      first = 16,
      after,
      signal,
      summary,
    } = id
      ? parse(runPage, opts)
      : { ...parse(page, opts), summary: undefined };
    const spec = definition(type);
    const session = openAccess(access, ws, required, signal);
    try {
      const auth = await enrollment.connect(session, spec);
      const task = id
        ? {
            action: 'job-runs',
            id,
            first,
            after,
            ...(summary ? { summary } : {}),
          }
        : { action: 'schedules', first, after };
      const input = parse(jobRequest, {
        ...auth,
        type,
        version: spec.version,
        task,
      });
      const result = reply(
        session,
        auth,
        spec,
        await session.request(signal =>
          session.core.access.recordJobs(input, signal)
        )
      );
      if (
        !id &&
        result.status === 'schedules' &&
        result.items.length <= first
      ) {
        return {
          items: result.items.map(item => visible(session, auth, type, item)),
          next: result.next,
        };
      }
      if (id && result.status === 'runs' && result.items.length <= first) {
        if (result.schedule.kind === 'event') access.check('records.history');
        if (!!summary !== !!result.summary) throw unavailable();
        return {
          schedule: visible(session, auth, type, result.schedule, id),
          ...(result.summary ? { summary: result.summary } : {}),
          items: result.items,
          next: result.next,
        };
      }
      throw unavailable();
    } finally {
      session.dispose();
    }
  }
  async function change(ws: WorkspaceInfo, input: Intent, opts: Options) {
    const { type, id } = input;
    const { signal } = parse(options, opts);
    const spec = definition(type);
    const start =
      input.kind === 'schedule' ||
      input.kind === 'resume' ||
      input.kind === 'replay' ||
      input.kind === 'retry';
    const permissions = [
      ...required,
      ...(start ? ['records.write' as const] : []),
      ...(input.kind === 'cancelChain' ? ['records.history' as const] : []),
    ];
    const guard = openReviewScope(access, ws, () => {}, permissions, true);
    const { session } = guard;
    const releases = [guard.cancelWith(signal)];
    const watchGrant = (grant: Parameters<typeof access.check>[0]) => {
      access.check(grant);
      const live = access.host.grants.signal(access.entry, grant);
      live.throwIfAborted();
      releases.push(guard.cancelWith(live));
    };
    const ensureDelivery = (d: z.infer<typeof draft>) => {
      const grants: Parameters<typeof access.check>[0][] = [];
      if (d.trigger) grants.push('records.history');
      if (d.steps.some(step => step.kind === 'notify'))
        grants.push('records.notify');
      if (d.steps.some(step => step.kind === 'request'))
        grants.push('records.export', 'records.connections');
      if (
        d.steps.some(
          step =>
            (step.kind === 'create' ||
              step.kind === 'update' ||
              step.kind === 'updateEvent') &&
            step.map
        )
      )
        grants.push('records.share');
      for (const grant of grants) watchGrant(grant);
    };
    try {
      signal?.throwIfAborted();
      if (session.core.local) throw unavailable();
      if (input.kind === 'schedule') ensureDelivery(input.draft);
      if (input.kind === 'replay') access.check('records.history');
      await guard.watch();
      const auth = await enrollment.connect(session, spec);
      const rowBase = rows(session) + auth.authority.policyVersion + '.';
      const jobsBase = base(session, auth);
      const change = proposal(input, rowBase, jobsBase);
      const header = { type, version: spec.version };
      const message = parse(jobRequest, {
        ...auth,
        ...header,
        task: { action: 'job-plan', change },
      });
      const wall = Date.now(),
        clock = performance.now();
      const result = reply(
        session,
        auth,
        spec,
        await session.request(s => session.core.access.recordJobs(message, s))
      );
      if (result.status !== 'review' || !!result.draft !== start)
        throw unavailable();
      if (change.kind === 'schedule') {
        if (JSON.stringify(change.draft) !== JSON.stringify(result.draft))
          throw stale();
      } else if (result.draft) ensureDelivery(result.draft);
      const links = result.draft?.trigger?.downstream ?? [];
      if (
        links.length !== (result.downstream?.length ?? 0) ||
        links.some(
          (link, i) =>
            link.id !== result.downstream?.[i].id ||
            link.revision !== result.downstream?.[i].revision
        )
      )
        throw stale();
      const grants = new Set(result.downstream?.flatMap(link => link.requires));
      if (grants.has('notify')) watchGrant('records.notify');
      if (grants.has('share')) watchGrant('records.share');
      if (grants.has('request')) {
        watchGrant('records.export');
        watchGrant('records.connections');
      }
      const connections =
        result.draft?.steps.filter(step => step.kind === 'request') ?? [];
      if (
        connections.length !== result.targets.length ||
        connections.some(
          (step, i) => result.targets[i].connection !== step.connection
        )
      )
        throw denied();
      guard.validFor(
        result.validFor - Math.max(Date.now() - wall, performance.now() - clock)
      );
      let next: Auth | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal: {
          kind: 'record-job',
          type,
          change,
          draft: result.draft,
          ...(result.downstream ? { downstream: result.downstream } : {}),
          targets: result.targets,
        },
        authorize: async () => {
          guard.check();
          next = await enrollment.connect(session, spec);
          if (
            base(session, next) !== jobsBase ||
            rows(session) + next.authority.policyVersion + '.' !== rowBase
          )
            throw stale();
        },
        commit: async () => {
          if (!next) throw stale();
          const current = next;
          const applied = parse(jobApply, {
            ...current,
            ...header,
            review: result.review,
            task: { action: 'job-apply', change },
          });
          const outcome = reply(
            session,
            current,
            spec,
            await session.request(s => {
              guard.check();
              signal?.throwIfAborted();
              releases[0]();
              return session.core.access.applyRecordJobs(applied, s);
            })
          );
          if (outcome.status !== 'saved') throw unavailable();
          return visible(session, current, type, outcome.schedule, id);
        },
      }));
    } finally {
      for (const release of releases) release();
      guard.close();
    }
  }
  const control =
    (kind: 'pause' | 'resume' | 'cancel') =>
    async (ws: WorkspaceInfo, ref: Target, opts: Options = {}) =>
      change(ws, { ...parse(target, ref), kind }, opts);
  const run =
    (kind: 'cancelRun' | 'retry' | 'cancelChain') =>
    async (ws: WorkspaceInfo, ref: Target, job: string, opts: Options = {}) =>
      change(
        ws,
        { ...parse(target, ref), kind, job: parse(retryKey, job) },
        opts
      );
  return {
    async list(ws: WorkspaceInfo, type: string, opts: Page = {}) {
      const result = await load(ws, parse(recordKey, type), opts);
      if ('schedule' in result) throw unavailable();
      return { items: result.items, next: result.next };
    },
    async runs(
      ws: WorkspaceInfo,
      input: z.input<typeof key>,
      opts: z.input<typeof runPage> = {}
    ) {
      const { id, type } = parse(key, input);
      const result = await load(ws, type, opts, id);
      if (!('schedule' in result)) throw unavailable();
      return {
        schedule: result.schedule,
        ...(result.summary ? { summary: result.summary } : {}),
        items: result.items,
        next: result.next,
      };
    },
    async schedule(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const record = structuredClone(parse(single, input));
      return change(ws, { kind: 'schedule', ...record }, opts);
    },
    async occurrences(
      ws: WorkspaceInfo,
      type: string,
      calendar: unknown,
      opts: z.input<typeof previewOptions> = {}
    ) {
      const checked = parse(jobCalendar, calendar);
      const { signal, first = 8, after } = parse(previewOptions, opts);
      const spec = definition(parse(recordKey, type));
      const session = openAccess(access, ws, required, signal);
      try {
        if (session.core.local) throw unavailable();
        const auth = await enrollment.connect(session, spec);
        const input = parse(jobRequest, {
          ...auth,
          type,
          version: spec.version,
          task: { action: 'job-occurrences', calendar: checked, first, after },
        });
        const result = reply(
          session,
          auth,
          spec,
          await session.request(pending =>
            session.core.access.recordJobs(input, pending)
          )
        );
        if (
          result.status !== 'occurrences' ||
          result.items.length > first ||
          result.items.some(
            (at, i, list) =>
              at < checked.startAt ||
              at >= checked.expiresAt ||
              (after !== undefined && at <= after) ||
              (i > 0 && list[i - 1] >= at)
          )
        )
          throw unavailable();
        return result.items;
      } finally {
        session.dispose();
      }
    },
    async batch(ws: WorkspaceInfo, raw: unknown, opts: Options = {}) {
      const input = parse(batch, raw);
      const { id, type, startAt, expiresAt, attempts, chunkSize, changes } =
        input;
      return change(
        ws,
        {
          kind: 'schedule',
          id,
          type,
          draft: {
            version: 1,
            startAt,
            expiresAt,
            attempts,
            timeZone: 'UTC',
            missed: 'latest',
            steps: [],
            batch: {
              size: chunkSize,
              changes: changes.map(item =>
                item.action === 'update'
                  ? {
                      action: item.action,
                      id: item.id,
                      version: item.version,
                      values: item.values,
                    }
                  : { action: item.action, id: item.id, values: item.values }
              ),
            },
          },
        },
        opts
      );
    },
    async replay(
      ws: WorkspaceInfo,
      ref: Target,
      afterEventId: string | null,
      opts: Options = {}
    ) {
      return change(
        ws,
        {
          ...parse(target, ref),
          kind: 'replay',
          after: parse(recordId.nullable(), afterEventId),
        },
        opts
      );
    },
    pause: control('pause'),
    resume: control('resume'),
    cancel: control('cancel'),
    cancelRun: run('cancelRun'),
    cancelChain: run('cancelChain'),
    retry: run('retry'),
  };
}
