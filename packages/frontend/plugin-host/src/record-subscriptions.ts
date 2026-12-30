import {
  historyCursor,
  type RecordEvent,
} from '@affine/realtime/record-history';
import { type RecordPage, recordQuery } from '@affine/realtime/record-query';
import { recordId, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, unavailable } from './access-session';
import { parse, PluginError } from './errors';
import { abortable } from './lifetime';
import { type BulkScope, openReviewScope } from './record-bulk-scope';
import type { recordHistory } from './record-history';
import type { createRecordQuery } from './record-query';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const selection = z
  .object({ id: recordId.optional(), after: historyCursor.optional() })
  .strict();
const liveQuery = recordQuery.omit({
  after: true,
  snapshot: true,
  groupAfter: true,
});
type Stop =
  | 'disposed'
  | 'cancelled'
  | 'stale'
  | 'gap'
  | 'offline'
  | 'closed'
  | 'permission_denied'
  | 'unavailable'
  | 'failed';
type EventPage = { events: RecordEvent[]; cursor: string; more: boolean };
type Update = { page: RecordPage; removed: string[]; changed: string[] };
type Listener<T> = (value: T) => void | Promise<void>;
type Active = {
  scope: BulkScope;
  check: () => void;
  muted: () => boolean;
  pin: (ms: number) => void;
  cursor: (value: string) => void;
  stop: (reason: Stop) => void;
};
type Args = z.input<typeof options>;
type Run = (live: Active) => Promise<boolean>;
function reason(error: unknown): Stop {
  if (error instanceof PluginError) {
    switch (error.code) {
      case 'permission_denied':
      case 'stale':
      case 'offline':
      case 'closed':
      case 'disposed':
        return error.code;
      case 'missing_capability':
        return 'permission_denied';
    }
  }
  return 'unavailable';
}

export function recordSubscriptions(
  access: AccessContext,
  definition: (type: string) => RecordType,
  history: ReturnType<typeof recordHistory>,
  pages: ReturnType<typeof createRecordQuery>
) {
  let count = 0;
  function observe(
    ws: WorkspaceInfo,
    opts: Args,
    replay: boolean,
    run: Run,
    initial?: string
  ) {
    if (count >= 8)
      throw new PluginError(
        'limit',
        'Dispose a record subscription before starting another'
      );
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const scope = openReviewScope(
      access,
      ws,
      () => {
        count--;
      },
      replay ? ['records.read', 'records.history'] : ['records.read'],
      false
    );
    count++;
    if (replay && scope.session.core.local) {
      scope.close();
      throw unavailable();
    }
    const active = scope.session.signal;
    let muted = false,
      ended = false,
      working = false;
    let cursor = initial;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let wall = Infinity,
      deadline = Infinity;
    let expire: ReturnType<typeof setTimeout> | undefined;
    let finish!: (reason: Stop) => void;
    const closed = new Promise<Stop>(done => {
      finish = done;
    });
    function stop(reason: Stop) {
      if (ended) return;
      ended = true;
      clearTimeout(timeout);
      clearTimeout(expire);
      active.removeEventListener('abort', lost);
      signal?.removeEventListener('abort', cancel);
      scope.close();
      finish(reason);
    }
    function lost() {
      stop(reason(active.reason));
    }
    function cancel() {
      stop('cancelled');
    }
    function check() {
      if (Date.now() >= wall || performance.now() >= deadline) stop('stale');
      scope.check();
    }
    active.addEventListener('abort', lost, { once: true });
    signal?.addEventListener('abort', cancel, { once: true });
    async function poll() {
      if (ended || working) return;
      working = true;
      try {
        check();
        const start = performance.now(),
          now = Date.now();
        const more = await run({
          scope,
          check,
          muted: () => muted,
          stop,
          cursor: value => {
            cursor = value;
          },
          pin(ms) {
            // Expiry is independent of the next timer or a pending listener.
            // Refresh the five-minute ceiling on each authenticated heartbeat.
            check();
            deadline = start + ms;
            wall = now + ms;
            clearTimeout(expire);
            check();
            expire = setTimeout(
              () => stop('stale'),
              Math.max(0, deadline - performance.now())
            );
          },
        });
        check();
        const delay = more ? 80 : globalThis.document?.hidden ? 15000 : 2000;
        timeout = setTimeout(() => {
          poll().catch((error: unknown) => stop(reason(error)));
        }, delay);
      } catch (error) {
        stop(reason(error));
      } finally {
        working = false;
      }
    }
    working = true;
    void scope
      .watch()
      .then(() => {
        working = false;
        return poll();
      })
      .catch((error: unknown) => stop(reason(error)));
    return {
      get cursor() {
        return cursor;
      },
      get muted() {
        return muted;
      },
      closed,
      mute(value: boolean) {
        if (ended) return;
        if (typeof value !== 'boolean')
          throw new PluginError('invalid', 'Expected a mute setting');
        if (muted === value) return;
        muted = value;
        if (!value && !working) {
          clearTimeout(timeout);
          poll().catch((error: unknown) => stop(reason(error)));
        }
      },
      dispose() {
        stop('disposed');
      },
    };
  }
  async function deliver<T>(live: Active, listener: Listener<T>, update: T) {
    live.check();
    if (live.muted()) return false;
    try {
      await abortable(
        live.scope.session.signal,
        Promise.resolve(listener(update))
      );
    } catch {
      live.stop('failed');
      return false;
    }
    live.check();
    return true;
  }
  return {
    subscribe(
      ws: WorkspaceInfo,
      type: string,
      query: z.input<typeof selection>,
      listener: Listener<EventPage>,
      opts: Args = {}
    ) {
      const spec = definition(type),
        q = parse(selection, query);
      if (typeof listener !== 'function')
        throw new PluginError('invalid', 'Expected an event listener');
      let after = q.after;
      return observe(
        ws,
        opts,
        true,
        async live => {
          const result = await history.read(live.scope.session, spec, {
            id: q.id,
            ...(after ? { after } : { tail: true }),
          });
          if (result.status === 'gap') {
            live.stop('gap');
            return false;
          }
          const { validFor, events, cursor, more } = result;
          live.pin(validFor);
          if (!events.length) {
            after = cursor;
            live.cursor(cursor);
            return false;
          }
          if (live.muted()) return false;
          if (await deliver(live, listener, { events, cursor, more })) {
            after = cursor;
            live.cursor(cursor);
          }
          return more;
        },
        q.after
      );
    },
    watchQuery(
      ws: WorkspaceInfo,
      type: string,
      query: z.input<typeof liveQuery>,
      listener: Listener<Update>,
      opts: Args = {}
    ) {
      const spec = definition(type),
        q = parse(liveQuery, query);
      if (typeof listener !== 'function')
        throw new PluginError('invalid', 'Expected a query listener');
      let marker: string | undefined, stamp: string | undefined;
      let previous = new Map<string, string>();
      return observe(ws, opts, false, async live => {
        const { session } = live.scope;
        let nextMarker: string | undefined;
        if (!session.core.local) {
          const result = await history.head(session, spec);
          live.pin(result.validFor);
          nextMarker = result.marker;
          // Changes to related records and links do not advance this type's head.
          if (nextMarker === marker && !q.where) return false;
        }
        if (live.muted()) return false;
        const page = await pages.query(ws, type, q, { signal: session.signal });
        live.check();
        if (page.snapshot === stamp) {
          marker = nextMarker;
          return false;
        }
        const next = new Map(page.items.map(row => [row.id, row.version]));
        const changed = page.items
          .filter(row => previous.get(row.id) !== row.version)
          .map(row => row.id);
        const removed = [...previous.keys()].filter(id => !next.has(id));
        const snapshot = page.snapshot;
        if (await deliver(live, listener, { page, changed, removed })) {
          stamp = snapshot;
          previous = next;
          marker = nextMarker;
          live.cursor(snapshot);
        }
        return false;
      });
    },
  };
}
