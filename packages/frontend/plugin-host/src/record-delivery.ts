import {
  deliveryApply,
  type DeliveryReply,
  deliveryReply,
  deliveryRequest,
  type Route,
  type RouteChange,
  routeChange,
  routeKind,
} from '@affine/realtime/record-delivery';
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
import { pushAccess } from './record-push';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  first: z.number().int().min(1).max(32).optional(),
  after: recordId.optional(),
});
const [follow, send, mute, remove] = routeChange.options;
const revision = z.string().min(1).max(128);
const input = z
  .object({
    type: recordKey,
    change: z.discriminatedUnion('action', [
      follow.extend({ revision: revision.optional() }),
      send.extend({ revision: revision.optional() }),
      mute.extend({ revision }),
      remove.extend({ revision }),
    ]),
  })
  .strict();
type Kind = Route['kind'];
const grants = {
  follow: ['records.read', 'records.notify'],
  send: [
    'records.read',
    'records.manage',
    'records.export',
    'records.connections',
  ],
} as const;
type Page = z.input<typeof page>;
type Options = z.input<typeof options>;
type Result = DeliveryReply['result'];
const kindOf = (change: RouteChange) =>
  'kind' in change ? change.kind : change.action;
export function recordDelivery(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  confirm?: ConfirmChange
) {
  type Auth = Awaited<ReturnType<typeof enrollment.connect>>;
  const prefix = {
    follow: revisionScope(access, 'records.notify'),
    send: revisionScope(access, 'records.connections'),
  };
  const base = (session: AccessSession, auth: Auth, kind: Kind) =>
    prefix[kind](session) + auth.authority.policyVersion + '.';
  function reply(
    session: AccessSession,
    auth: Auth,
    spec: RecordType,
    raw: unknown
  ): Result {
    session.validate();
    const response = deliveryReply.safeParse(raw);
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
      throw new PluginError(result.code, 'Record delivery unavailable');
    return result;
  }
  function present(
    route: Route,
    auth: Auth,
    kind: Kind,
    type: string,
    prefix: string,
    id?: string
  ) {
    if (
      route.type !== type ||
      route.owner !== auth.accountId ||
      route.kind !== kind ||
      (id && route.id !== id) ||
      (route.settings
        ? route.settings.action !== kind
        : route.state !== 'inactive')
    )
      throw denied();
    return { ...route, revision: prefix + route.revision };
  }
  async function list(
    ws: WorkspaceInfo,
    type: string,
    kind: Kind,
    opts: Options = {}
  ) {
    const { signal } = parse(options, opts);
    const spec = definition(parse(recordKey, type));
    const session = openAccess(
      access,
      ws,
      grants[parse(routeKind, kind)],
      signal
    );
    try {
      const auth = await enrollment.connect(session, spec);
      const task = { action: 'routes', kind };
      const request = parse(deliveryRequest, {
        ...auth,
        type,
        version: spec.version,
        task,
      });
      const result = reply(
        session,
        auth,
        spec,
        await session.request(s =>
          session.core.access.recordDelivery(request, s)
        )
      );
      if (
        result.status !== 'routes' ||
        (kind === 'follow' && result.items.length > 1)
      )
        throw unavailable();
      const scope = base(session, auth, kind);
      return result.items.map(item => present(item, auth, kind, type, scope));
    } finally {
      session.dispose();
    }
  }
  async function history(
    ws: WorkspaceInfo,
    type: string,
    kind: Kind,
    opts: Page = {}
  ) {
    const { signal, first = 16, after } = parse(page, opts);
    const spec = definition(parse(recordKey, type));
    const session = openAccess(
      access,
      ws,
      grants[parse(routeKind, kind)],
      signal
    );
    try {
      const auth = await enrollment.connect(session, spec);
      const task = { action: 'delivery-log', kind, first, after };
      const req = parse(deliveryRequest, {
        ...auth,
        type,
        version: spec.version,
        task,
      });
      const result = reply(
        session,
        auth,
        spec,
        await session.request(s => session.core.access.recordDelivery(req, s))
      );
      if (result.status !== 'log' || result.items.length > first)
        throw unavailable();
      if (
        result.items.some(
          item =>
            (item.channel === 'request') !== (kind === 'send') ||
            !!item.connection !== (kind === 'send')
        )
      )
        throw denied();
      return { items: result.items, next: result.next };
    } finally {
      session.dispose();
    }
  }
  async function change(
    ws: WorkspaceInfo,
    request: unknown,
    opts: Options = {}
  ) {
    const { type, change: original } = parse(input, request);
    const kind = kindOf(original);
    const { signal } = parse(options, opts);
    const spec = definition(type);
    const guard = openReviewScope(access, ws, () => {}, grants[kind], true);
    const { session } = guard;
    const release = guard.cancelWith(signal);
    try {
      signal?.throwIfAborted();
      if (session.core.local) throw unavailable();
      await guard.watch();
      const auth = await enrollment.connect(session, spec);
      const scope = base(session, auth, kind);
      if (original.revision && !original.revision.startsWith(scope))
        throw stale();
      const change = parse(
        routeChange,
        original.revision
          ? { ...original, revision: original.revision.slice(scope.length) }
          : original
      );
      const header = { type, version: spec.version };
      const initial = parse(deliveryRequest, {
        ...auth,
        ...header,
        task: { action: 'delivery-plan', change },
      });
      const wall = Date.now(),
        clock = performance.now();
      const reviewed = reply(
        session,
        auth,
        spec,
        await session.request(s =>
          session.core.access.recordDelivery(initial, s)
        )
      );
      if (reviewed.status !== 'review') throw unavailable();
      const { before, destination } = reviewed;
      if (
        !!before !== !!original.revision ||
        !!destination !== (change.action === 'send')
      )
        throw denied();
      if (
        before &&
        present(before, auth, kind, type, scope, change.id).revision !==
          original.revision
      )
        throw stale();
      if (destination) {
        let origin: URL;
        try {
          origin = new URL(destination.origin);
        } catch {
          throw unavailable();
        }
        if (
          origin.protocol !== 'https:' ||
          origin.origin !== destination.origin ||
          destination.expiresAt <= Date.now()
        )
          throw denied();
      }
      guard.validFor(
        reviewed.validFor -
          Math.max(Date.now() - wall, performance.now() - clock)
      );
      let held: Auth | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal: {
          kind: kind === 'send' ? 'record-delivery' : 'record-follow',
          ownerId: auth.accountId,
          type,
          change,
          before,
          destination,
        },
        authorize: async () => {
          guard.check();
          held = await enrollment.connect(session, spec);
          if (base(session, held, kind) !== scope) throw stale();
        },
        commit: async () => {
          if (!held) throw stale();
          const current = held;
          const apply = parse(deliveryApply, {
            ...current,
            ...header,
            task: { action: 'delivery-apply', change },
            review: reviewed.review,
          });
          const saved = reply(
            session,
            current,
            spec,
            await session.request(s => {
              guard.check();
              signal?.throwIfAborted();
              release();
              return session.core.access.applyRecordDelivery(apply, s);
            })
          );
          if (change.action === 'remove') {
            if (saved.status !== 'removed' || saved.id !== change.id)
              throw unavailable();
            return 'removed' as const;
          }
          if (saved.status !== 'saved') throw unavailable();
          const item = present(
            saved.route,
            current,
            kind,
            type,
            scope,
            change.id
          );
          if (
            item.revision === original.revision ||
            item.state !== (change.action === 'mute' ? 'muted' : 'active')
          )
            throw unavailable();
          return item;
        },
      }));
    } finally {
      release();
      guard.close();
    }
  }
  return {
    list,
    history,
    change,
    push: pushAccess(access, definition, enrollment, confirm),
  };
}
