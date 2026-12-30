import {
  type Edge,
  edge,
  edgeApply,
  type EdgeChange,
  edgeChange,
  edgeDraft,
  edgeReply,
  type EdgeRequest,
  edgeRequest,
  endKey,
  type Endpoint,
  fits,
  matchesEdge,
  type Selection,
  selection,
} from '@affine/realtime/record-edges';
import { recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied, unavailable } from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { type BulkScope, openReviewScope } from './record-bulk-scope';
import { planLocalCleanup } from './record-edge-cleanup';
import { type EdgeTargetGuard, withEdgeTargets } from './record-edge-targets';
import { edgeStorage } from './record-edges-local';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const query = selection.extend({ type: recordKey });
const draft = edgeDraft.extend({ type: recordKey });
const issue = edge.extend({
  type: recordKey,
  workspaceId: z.string(),
  extensionId: z.string(),
  missing: z.array(z.enum(['from', 'to'])).max(2),
});
type Options = z.input<typeof options>;
const sides = ['from', 'to'] as const;
const invalid = () =>
  new PluginError(
    'invalid',
    'Select a declared relationship and matching endpoints'
  );
const key = (row: Edge) =>
  [row.key, endKey(row.from), endKey(row.to)].join('/');

export function recordRelationships(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  function connection(
    active: BulkScope,
    spec: RecordType,
    connected: Connected
  ) {
    const { session } = active;
    const target = { ...connected, type: spec.type, version: spec.version };
    function verify(raw: unknown) {
      active.check();
      const parsed = edgeReply.safeParse(raw);
      if (!parsed.success) throw unavailable();
      const { authority, type, version, result } = parsed.data;
      enrollment.verify(session, target, parsed.data);
      if (
        type !== spec.type ||
        version !== spec.version ||
        authority.leaseId !== connected.authority.leaseId ||
        authority.enrollmentId !== connected.authority.enrollmentId ||
        authority.policyVersion !== connected.authority.policyVersion
      )
        throw denied();
      if (result.status === 'error')
        throw new PluginError(result.code, 'Record relationship unavailable');
      return result;
    }
    const request = async (task: EdgeRequest['task']) => {
      const message = parse(edgeRequest, { ...target, task });
      return verify(
        await session.request(signal =>
          session.core.access.recordEdges(message, signal)
        )
      );
    };
    return { verify, target, request };
  }
  function relation(spec: RecordType, key: string) {
    const current = spec.relationships?.find(item => item.key === key);
    if (!current) throw invalid();
    return current;
  }
  function present(
    ws: WorkspaceInfo,
    type: string,
    value: Edge,
    guard: EdgeTargetGuard
  ) {
    return {
      ...value,
      workspaceId: ws.id,
      extensionId: data.id,
      type,
      missing: sides.filter(side => guard.missing(value[side])),
    };
  }
  async function read(
    ws: WorkspaceInfo,
    type: string,
    selector: Selection | undefined,
    opts: Options
  ) {
    const spec = definition(type);
    const selected = selector ? relation(spec, selector.key) : undefined;
    if (
      selector &&
      (!selected || !fits(ws.id, selected, selector.side, selector.endpoint))
    )
      throw invalid();
    if (!spec.relationships) throw invalid();
    const native = (selected ? [selected] : spec.relationships).some(
      r => r.from !== 'record' || r.to !== 'record'
    );
    const { signal } = parse(options, opts);
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        ...(!selector ? ['records.export' as const] : []),
        ...(native ? ['notes.read' as const] : []),
        ...(!selector && native ? ['notes.export' as const] : []),
      ],
      false
    );
    const forget = active.cancelWith(signal);
    const { session } = active;
    try {
      signal?.throwIfAborted();
      await active.watch();
      const fetch = async () => {
        if (session.core.local)
          return edgeStorage(data, active, spec).list(selector);
        const connected = await enrollment.connect(session, spec);
        const result = await connection(active, spec, connected).request(
          selector ? { action: 'list', selector } : { action: 'export' }
        );
        if (result.status !== 'edges') throw unavailable();
        return result.edges;
      };
      const rows = await fetch();
      const ids = new Set<string>(),
        pairs = new Set<string>(),
        targets = new Set<string>();
      const wanted: Endpoint[] = selector ? [selector.endpoint] : [];
      for (const row of rows) {
        const rel = relation(spec, row.key);
        if (
          !matchesEdge(ws.id, rel, row) ||
          ids.has(row.id) ||
          pairs.has(key(row)) ||
          (selector &&
            (selector.key !== row.key ||
              endKey(row[selector.side]) !== endKey(selector.endpoint)))
        )
          throw unavailable();
        ids.add(row.id);
        pairs.add(key(row));
        if (rel.cardinality === 'one-to-many') {
          const target = row.key + '/' + endKey(row.to);
          if (targets.has(target)) throw unavailable();
          targets.add(target);
        }
        wanted.push(row.from, row.to);
      }
      return await withEdgeTargets(
        access,
        active,
        ws,
        wanted,
        selector ? 'list' : 'export',
        async guard => {
          if (
            wanted.some(value => value.kind !== 'record') &&
            JSON.stringify(await fetch()) !== JSON.stringify(rows)
          )
            throw stale();
          guard.check();
          return rows
            .filter(item => guard.visible(item.from) && guard.visible(item.to))
            .map(item => present(ws, type, item, guard));
        }
      );
    } finally {
      forget();
      active.close();
    }
  }

  async function change(
    ws: WorkspaceInfo,
    type: string,
    input: EdgeChange[],
    opts: Options
  ) {
    const changes = parse(z.array(edgeChange).min(1).max(16), input);
    const spec = definition(type);
    const operation = changes[0].operation;
    const link = operation === 'link';
    const wanted: Endpoint[] = [];
    for (const item of changes) {
      const rel = relation(spec, item.value.key);
      if (item.operation !== operation || !matchesEdge(ws.id, rel, item.value))
        throw invalid();
      wanted.push(item.value.from, item.value.to);
    }
    const { signal } = parse(options, opts);
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        'records.write',
        ...(link ? ['records.share' as const] : []),
        ...(wanted.some(value => value.kind !== 'record')
          ? ['notes.read' as const]
          : []),
      ],
      true
    );
    const forget = active.cancelWith(signal);
    const { session } = active;
    try {
      signal?.throwIfAborted();
      await active.watch();
      return await withEdgeTargets(
        access,
        active,
        ws,
        wanted,
        operation,
        async guard => {
          const local = session.core.local
            ? edgeStorage(data, active, spec)
            : undefined;
          const plan = async () => {
            if (local) {
              await local.apply(changes);
              return;
            }
            const connected = await enrollment.connect(session, spec);
            const start = performance.now(),
              wall = Date.now();
            const reply = await connection(active, spec, connected).request({
              action: 'plan',
              changes,
            });
            if (reply.status !== 'review') throw unavailable();
            active.validFor(
              reply.validFor -
                Math.max(performance.now() - start, Date.now() - wall)
            );
            return { review: reply.review, authority: connected.authority };
          };
          const before = await plan();
          guard.check();
          let approved: Connected | undefined;
          return confirmedChange(access, session, confirm, async () => ({
            proposal: {
              kind: 'record-edge',
              type,
              changes,
              missing: wanted.filter(guard.missing).map(endKey),
            },
            authorize: async () => {
              await guard.authorize();
              if (before) {
                approved = await enrollment.connect(session, spec);
                if (
                  approved.authority.enrollmentId !==
                    before.authority.enrollmentId ||
                  approved.authority.policyVersion !==
                    before.authority.policyVersion
                )
                  throw stale();
              }
              guard.check();
            },
            commit: async () => {
              const dispatch = () => {
                guard.check();
                signal?.throwIfAborted();
                forget();
              };
              let rows: Edge[];
              if (local) rows = await local.apply(changes, dispatch);
              else {
                if (!approved || !before) throw stale();
                const channel = connection(active, spec, approved);
                const msg = parse(edgeApply, {
                  ...channel.target,
                  task: { action: 'commit', changes },
                  review: before.review,
                });
                const reply = channel.verify(
                  await session.request(pending => {
                    dispatch();
                    return session.core.access.applyRecordEdges(msg, pending);
                  })
                );
                if (reply.status !== 'applied') throw unavailable();
                rows = reply.edges;
              }
              if (rows.length !== changes.length) throw unavailable();
              guard.check();
              return rows.map((row, index) => {
                const item = changes[index];
                if (
                  row.key !== item.value.key ||
                  endKey(row.from) !== endKey(item.value.from) ||
                  endKey(row.to) !== endKey(item.value.to) ||
                  (item.operation === 'unlink' && row.id !== item.value.id)
                )
                  throw unavailable();
                return present(ws, type, row, guard);
              });
            },
          }));
        }
      );
    } finally {
      forget();
      active.close();
    }
  }

  async function removeMissing(
    ws: WorkspaceInfo,
    input: string,
    opts: Options = {}
  ) {
    const type = parse(recordKey, input);
    const spec = definition(type);
    if (!spec.relationships) throw invalid();
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const active = openReviewScope(
      access,
      { id: ws.id },
      () => {},
      [
        'records.read',
        'records.write',
        'records.delete',
        'records.manage',
        'notes.read',
      ],
      true
    );
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      await active.watch();
      const local = session.core.local
        ? await planLocalCleanup(data, active, spec)
        : undefined;
      const reviewCloud = async () => {
        const connected = await enrollment.connect(session, spec);
        const start = performance.now(),
          wall = Date.now();
        const reply = await connection(active, spec, connected).request({
          action: 'planCleanup',
        });
        if (reply.status === 'cleaned' && reply.count === 0) return;
        if (reply.status !== 'cleanupReview') throw unavailable();
        active.validFor(
          reply.validFor -
            Math.max(performance.now() - start, Date.now() - wall)
        );
        return {
          review: reply.review,
          count: reply.count,
          authority: connected.authority,
        };
      };
      const plan = local ? undefined : await reviewCloud();
      const count = local?.count ?? plan?.count ?? 0;
      if (!count) return 0;
      let approved: Connected | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal: {
          kind: 'record-edge',
          type,
          changes: [],
          missing: [],
          cleanup: count,
        },
        authorize: async () => {
          if (local) return local.authorize();
          approved = await enrollment.connect(session, spec);
          if (
            !plan ||
            approved.authority.enrollmentId !== plan.authority.enrollmentId ||
            approved.authority.policyVersion !== plan.authority.policyVersion
          )
            throw stale();
        },
        commit: async () => {
          const dispatch = () => {
            active.check();
            signal?.throwIfAborted();
            forget();
          };
          if (local) return local.commit(dispatch);
          if (!approved || !plan) throw stale();
          const channel = connection(active, spec, approved);
          const message = parse(edgeApply, {
            ...channel.target,
            task: { action: 'cleanup' },
            review: plan.review,
          });
          const result = channel.verify(
            await session.request(pending => {
              dispatch();
              return session.core.access.applyRecordEdges(message, pending);
            })
          );
          if (result.status !== 'cleaned' || result.count !== count)
            throw unavailable();
          return result.count;
        },
      }));
    } finally {
      forget();
      active.close();
    }
  }

  return {
    api: {
      removeMissing,
      async list(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
        const { type, ...selector } = parse(query, input);
        return read({ id: ws.id }, type, selector, opts);
      },
      async link(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
        const { type, ...value } = parse(draft, input);
        const result = await change(
          { id: ws.id },
          type,
          [{ operation: 'link', value }],
          opts
        );
        return result === 'cancelled' ? result : result[0];
      },
      async unlink(ws: WorkspaceInfo, input: unknown, opts: Options = {}) {
        const {
          type,
          workspaceId,
          extensionId,
          missing: _missing,
          ...value
        } = parse(issue, input);
        if (workspaceId !== ws.id || extensionId !== data.id) throw invalid();
        const result = await change(
          { id: workspaceId },
          type,
          [{ operation: 'unlink', value }],
          opts
        );
        return result === 'cancelled'
          ? ('cancelled' as const)
          : ('removed' as const);
      },
    },
    exportEdges: (ws: WorkspaceInfo, type: string, opts: Options) =>
      read(ws, type, undefined, opts),
    restore: (
      ws: WorkspaceInfo,
      type: string,
      changes: EdgeChange[],
      opts: Options
    ) => change(ws, type, changes, opts),
  };
}
