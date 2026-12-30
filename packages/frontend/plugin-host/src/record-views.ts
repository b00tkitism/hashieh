import { viewPageOptions } from '@affine/realtime/record-query';
import {
  projectView,
  type StoredView,
  viewApply,
  viewChange,
  type ViewDefinition,
  viewDefinition,
  viewFields,
  type ViewReply,
  viewReply,
  type ViewRequest,
  viewRequest,
} from '@affine/realtime/record-views';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import { checked } from './record-query';
import { localPage } from './record-query-local';
import { localViews } from './record-views-local';
import type { WorkspaceInfo } from './workspace';

const signal = z.instanceof(AbortSignal).optional();
const options = z.object({ signal }).strict();
const version = z.string().min(1).max(2048);
const locator = z.string().min(1).max(1024);
const opening = viewPageOptions.extend({
  expected: version.optional(),
  signal,
});
const draft = z
  .object({
    link: locator.optional(),
    expected: version.optional(),
    definition: viewDefinition,
  })
  .strict()
  .refine(d => (d.link === undefined) === (d.expected === undefined));
const saved = z
  .object({ link: locator, version, definition: viewDefinition })
  .strict();
type Result = ViewReply['result'];
type Options = z.input<typeof options>;
const invalid = () =>
  new PluginError('invalid', 'Check the view link, columns and query');
function revision(value: string, base: string) {
  const suffix = value.slice(base.length);
  if (!value.startsWith(base) || !recordId.safeParse(suffix).success)
    throw stale();
  return suffix;
}

export function recordViews(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  // A link is a locator, not an access token. A foreign workspace is never
  // switched or implicitly opened while resolving one.
  function parseLink(ws: WorkspaceInfo, input: string) {
    const parts = parse(locator, input).split('/');
    if (
      parts.length !== 5 ||
      parts[0] !== 'record-view:1' ||
      parts[1] !== ws.id ||
      parts[2] !== data.id
    )
      throw invalid();
    return { type: parse(recordKey, parts[3]), id: parse(recordId, parts[4]) };
  }
  function context(
    session: AccessSession,
    spec: RecordType,
    connected?: Connected
  ) {
    const fields = { type: spec.type, version: spec.version };
    const base =
      scope(session) +
      (connected ? connected.authority.policyVersion + '.' : '');
    const local = connected
      ? undefined
      : localViews(data, session, spec, access.host.dataAccount);
    function deliver(view: StoredView, id?: string) {
      session.validate();
      if (
        (id && view.id !== id) ||
        !viewFields(spec, view.definition) ||
        (local && view.definition.visibility !== 'private')
      )
        throw unavailable();
      return {
        link: [
          'record-view:1',
          session.workspace.id,
          data.id,
          spec.type,
          view.id,
        ].join('/'),
        version: base + view.version,
        definition: view.definition,
      };
    }
    function verify(raw: unknown) {
      session.validate();
      const parsed = viewReply.safeParse(raw);
      if (!connected || !parsed.success) throw unavailable();
      enrollment.verify(session, connected, parsed.data);
      const { authority, type, version, result } = parsed.data;
      if (
        type !== fields.type ||
        version !== fields.version ||
        authority.leaseId !== connected.authority.leaseId ||
        authority.enrollmentId !== connected.authority.enrollmentId ||
        authority.policyVersion !== connected.authority.policyVersion
      )
        throw denied();
      if (result.status === 'error')
        throw new PluginError(result.code, 'Saved view unavailable');
      return result;
    }
    async function request(task: ViewRequest['task']) {
      if (!connected) throw unavailable();
      const msg = parse(viewRequest, { ...connected, ...fields, task });
      return verify(
        await session.request(pending =>
          session.core.access.recordViews(msg, pending)
        )
      );
    }
    return { spec, session, base, fields, local, deliver, request, verify };
  }
  async function read<T>(
    ws: WorkspaceInfo,
    type: string,
    opts: Options,
    run: (ctx: ReturnType<typeof context>) => Promise<T>
  ) {
    const spec = definition(type);
    const session = openAccess(
      access,
      ws,
      ['records.read'],
      parse(options, opts).signal,
      true
    );
    try {
      const connected = session.core.local
        ? undefined
        : await enrollment.connect(session, spec);
      const result = await run(context(session, spec, connected));
      session.validate();
      return result;
    } finally {
      session.dispose();
    }
  }

  async function change(
    ws: WorkspaceInfo,
    spec: RecordType,
    id: string,
    expected: string | undefined,
    definition: ViewDefinition | null,
    visibility: ViewDefinition['visibility'],
    opts: Options
  ) {
    if (definition && !viewFields(spec, definition)) throw invalid();
    const { signal } = parse(options, opts);
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        'records.write',
        ...(visibility === 'shared' ? ['records.share' as const] : []),
      ],
      true
    );
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      signal?.throwIfAborted();
      await active.watch();
      const connected = session.core.local
        ? undefined
        : await enrollment.connect(session, spec);
      const { base, fields, local, deliver, request } = context(
        session,
        spec,
        connected
      );
      const plan = parse(viewChange, {
        id,
        visibility,
        definition,
        expected: expected ? revision(expected, base) : null,
      });
      const start = performance.now(),
        wall = Date.now();
      let before: StoredView | null,
        review: Extract<Result, { status: 'review' }> | undefined;
      if (local) before = await local.plan(plan);
      else {
        const result = await request({ action: 'plan', change: plan });
        if (result.status !== 'review') throw unavailable();
        review = result;
        active.validFor(
          result.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        before = result.before;
      }
      active.check();
      if (
        (before?.version ?? null) !== plan.expected ||
        (before && deliver(before, id).definition.visibility !== visibility)
      )
        throw unavailable();
      let next: Connected | undefined;
      const dispatch = () => {
        active.check();
        signal?.throwIfAborted();
        forget();
      };
      return await confirmedChange(access, session, confirm, async () => ({
        proposal: {
          kind: 'record-view',
          type: spec.type,
          id,
          before: before?.definition,
          after: definition ?? undefined,
        },
        authorize: async () => {
          if (connected) next = await enrollment.connect(session, spec);
          if (context(session, spec, next).base !== base) throw stale();
          active.check();
        },
        commit: async () => {
          let updated: StoredView | null;
          if (local) updated = await local.commit(plan, dispatch);
          else {
            if (!next || !review) throw stale();
            const upload = parse(viewApply, {
              ...next,
              ...fields,
              review: review.review,
              task: { action: 'commit', change: plan },
            });
            const response = await session.request(pending => {
              dispatch();
              return session.core.access.applyRecordViews(upload, pending);
            });
            const result = context(session, spec, next).verify(response);
            if (result.status === 'removed' && result.id === id) updated = null;
            else if (result.status === 'saved') updated = result.view;
            else throw unavailable();
          }
          if (!updated && !definition) return null;
          if (
            !updated ||
            updated.version === plan.expected ||
            JSON.stringify(updated.definition) !== JSON.stringify(definition)
          )
            throw unavailable();
          return deliver(updated, id);
        },
      }));
    } finally {
      forget();
      active.close();
    }
  }

  return {
    list(ws: WorkspaceInfo, type: string, opts: Options = {}) {
      return read(ws, type, opts, async ({ local, deliver, request }) => {
        const reply = local
          ? { status: 'list' as const, views: await local.list() }
          : await request({ action: 'list' });
        if (
          reply.status !== 'list' ||
          new Set(reply.views.map(view => view.id)).size !== reply.views.length
        )
          throw unavailable();
        return reply.views.map(view => deliver(view));
      });
    },
    async get(ws: WorkspaceInfo, link: string, opts: Options = {}) {
      const { type, id } = parseLink(ws, link);
      return read(ws, type, opts, async ({ local, deliver, request }) => {
        if (local) return deliver(await local.get(id), id);
        const result = await request({ action: 'get', id });
        if (result.status !== 'view') throw unavailable();
        return deliver(result.view, id);
      });
    },
    async open(
      ws: WorkspaceInfo,
      link: string,
      opts: z.input<typeof opening> = {}
    ) {
      const { type, id } = parseLink(ws, link);
      const { signal, expected, ...page } = parse(opening, opts);
      if ((page.after || page.snapshot || page.groupAfter) && !expected)
        throw invalid();
      return read(
        ws,
        type,
        { signal },
        async ({ local, session, base, deliver, spec, request }) => {
          const wanted = expected ? revision(expected, base) : undefined;
          if (local) {
            const stored = await local.get(id);
            if (wanted && wanted !== stored.version) throw stale();
            const query = { ...stored.definition.query, ...page };
            const rows = await localPage(data, session, spec, query, base);
            if ((await local.get(id)).version !== stored.version) throw stale();
            return {
              view: deliver(stored, id),
              page: checked(
                projectView(rows, stored.definition),
                spec,
                query,
                base
              ),
            };
          }
          const reply = await request({
            action: 'open',
            id,
            page,
            ...(wanted ? { expected: wanted } : {}),
          });
          if (
            reply.status !== 'opened' ||
            (wanted && reply.view.version !== wanted)
          )
            throw unavailable();
          const view = deliver(reply.view, id);
          const query = { ...view.definition.query, ...page };
          return {
            view,
            page: checked(
              projectView(reply.page, view.definition),
              spec,
              query,
              base
            ),
          };
        }
      );
    },
    async save(
      ws: WorkspaceInfo,
      type: string,
      input: unknown,
      opts: Options = {}
    ) {
      const value = parse(draft, input);
      const key = value.link
        ? parseLink(ws, value.link)
        : { type, id: crypto.randomUUID() };
      if (key.type !== type) throw invalid();
      const saved = await change(
        ws,
        definition(type),
        key.id,
        value.expected,
        value.definition,
        value.definition.visibility,
        opts
      );
      if (!saved) throw unavailable();
      return saved;
    },
    async remove(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
      const value = parse(saved, input);
      const { type, id } = parseLink(ws, value.link);
      const result = await change(
        ws,
        definition(type),
        id,
        value.version,
        null,
        value.definition.visibility,
        opts
      );
      if (result === 'cancelled') return 'cancelled' as const;
      if (result !== null) throw unavailable();
      return 'removed' as const;
    },
  };
}
