import { skip } from 'rxjs';
import { z } from 'zod';

import {
  type AccessContext,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import {
  calendarId,
  type CalendarRange,
  calendarStale,
  nativeCalendar,
} from './calendar-data';
import { parse, PluginError } from './errors';
import { openIntegrationSettings } from './integration-settings';
import { invoke } from './lifetime';
import type { WorkspaceInfo } from './workspace';
import { inspectWorkspace } from './workspace-inspection';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const timestamp = z.number().int().min(-62135596800000).max(253402300799999);
const range = z
  .object({
    from: timestamp,
    to: timestamp,
    calendarIds: z
      .array(z.string().regex(calendarId))
      .min(1)
      .max(64)
      .optional(),
  })
  .strict();
type Options = z.infer<typeof options>;
type Page = z.infer<typeof page>;
type CalendarChange = {
  status: 'ready' | 'permission_denied' | 'offline' | 'unavailable';
  calendars: boolean;
  events: boolean;
};
type Native = ReturnType<typeof nativeCalendar>;
type Snapshot = Awaited<ReturnType<Native['read']>>;
type Listener = (change: CalendarChange) => void;
const limit = () => new PluginError('limit', 'Too many calendar requests');

function interval(input: CalendarRange) {
  if (Array.isArray(input?.calendarIds) && input.calendarIds.length > 64)
    throw new PluginError('invalid', 'Too many calendars');
  const value = parse(range, input);
  if (
    value.from >= value.to ||
    value.to - value.from > 32 * 86400000 ||
    (value.calendarIds &&
      new Set(value.calendarIds).size !== value.calendarIds.length)
  )
    throw new PluginError('invalid', 'Invalid calendar range');
  value.calendarIds?.sort();
  return value;
}

export function calendarAPI(context: AccessContext) {
  const {
    entry: { lifetime },
  } = context;
  const cursors = new Map<string, { key: string; offset: number }>();
  const scope = revisionScope(context, 'calendar.read', () => cursors.clear());
  let active = 0,
    watchers = 0;

  async function read<T>(
    ws: WorkspaceInfo,
    selection: CalendarRange | undefined,
    signal: AbortSignal | undefined,
    deliver: (snapshot: Snapshot, owner: string, source: Native['source']) => T
  ): Promise<T> {
    if (active >= 8) throw limit();
    active++;
    try {
      return await inspectWorkspace(
        context,
        ws,
        { integration: 'calendar.read' },
        { signal },
        async session => {
          const adapter = nativeCalendar(session);
          const snapshot = await adapter.read(selection);
          return check => {
            check();
            adapter.validate();
            return deliver(snapshot, scope(session), adapter.source);
          };
        }
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      active--;
    }
  }

  function result<T>(items: readonly T[], options: Page, key: string) {
    const { cursor, limit = 50 } = options;
    const position = cursor ? cursors.get(cursor) : undefined;
    if (cursor && position?.key !== key) throw calendarStale();
    const start = position?.offset ?? 0;
    const end = start + limit;
    const next = items.slice(start, end);
    if (end >= items.length) return { items: next };
    if (cursors.size >= 32) {
      const oldest = cursors.keys().next().value;
      if (oldest) cursors.delete(oldest);
    }
    const token = crypto.randomUUID();
    cursors.set(token, { key, offset: end });
    return { items: next, cursor: token };
  }

  function onDidChange(
    ws: WorkspaceInfo,
    input: CalendarRange,
    listener: Listener,
    raw: Options = {}
  ) {
    if (typeof listener !== 'function')
      throw new PluginError('invalid', 'Expected a calendar listener');
    if (watchers >= 4) throw limit();
    const { signal } = parse(options, raw);
    const selection = interval(input);
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      ['calendar.read'],
      signal ? AbortSignal.any([signal, end.signal]) : end.signal
    );
    const current = { id: session.workspace.id };
    const notify = lifetime.timed('event:calendar', listener);
    let known: Pick<Snapshot, 'calendarsVersion' | 'eventsVersion'> | undefined;
    let status: CalendarChange['status'] | undefined;
    let stopNative: (() => void) | undefined;
    let stopAccess: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    let nextDelay: number | undefined;
    let staleAttempts = 0;
    const active = () => !session.signal.aborted;
    function publish(change: CalendarChange) {
      if (!active()) return;
      if (change.status === status && !change.calendars && !change.events)
        return;
      status = change.status;
      invoke(() => notify(change), 'Calendar listener failed');
    }
    function hide(reason: Exclude<CalendarChange['status'], 'ready'>) {
      known = undefined;
      stopNative?.();
      stopNative = undefined;
      publish({ status: reason, calendars: false, events: false });
    }
    function schedule(delay = 600) {
      if (!active()) return;
      if (pending) {
        nextDelay = Math.max(nextDelay ?? 0, delay);
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(begin, delay);
    }
    function invalidate() {
      pending?.abort();
      hide('unavailable');
      schedule();
    }
    function lost(reason: 'offline' | 'permission_denied') {
      stopAccess?.();
      stopAccess = undefined;
      pending?.abort();
      hide(reason);
      schedule(60000);
    }
    const disconnected = () => lost('offline');
    const resume = () => schedule();
    function observe(source: Native['source']) {
      const changed = () => schedule();
      const subscription = source.pipe(skip(1)).subscribe(changed);
      return () => subscription.unsubscribe();
    }
    function begin() {
      tick().catch(() => hide('unavailable'));
    }
    async function tick() {
      if (!active() || pending) return;
      const run = new AbortController();
      pending = run;
      nextDelay = undefined;
      try {
        session.validate();
        if (globalThis.navigator?.onLine === false) {
          hide('offline');
          return;
        }
        if (!stopAccess) {
          const dispose = session.core.access.watchAccess(
            'workspace.members.changed',
            invalidate,
            () => lost('permission_denied'),
            {
              ready: () => {},
              offline: disconnected,
              quotaChanged: () => {},
            }
          );
          if (run.signal.aborted || !active()) {
            dispose();
            return;
          }
          stopAccess = dispose;
        }
        const live = AbortSignal.any([session.signal, run.signal]);
        await read(current, selection, live, (snapshot, _owner, source) => {
          live.throwIfAborted();
          staleAttempts = 0;
          stopNative ??= observe(source);
          const { calendarsVersion, eventsVersion } = snapshot;
          const calendars = calendarsVersion !== known?.calendarsVersion;
          const events = eventsVersion !== known?.eventsVersion;
          known = { calendarsVersion, eventsVersion };
          publish({ status: 'ready', calendars, events });
        });
      } catch (error) {
        if (!active() || run.signal.aborted) return;
        const code = error instanceof PluginError ? error.code : 'unavailable';
        if (code === 'stale' && ++staleAttempts <= 2) schedule();
        hide(
          code === 'offline' || code === 'permission_denied'
            ? code
            : 'unavailable'
        );
      } finally {
        pending = undefined;
        if (active()) schedule(nextDelay ?? 60000);
      }
    }
    watchers++;
    const sub = lifetime.add(() => {
      watchers--;
      session.signal.removeEventListener('abort', sub.dispose);
      end.abort();
      pending?.abort();
      clearTimeout(timer);
      stopNative?.();
      stopAccess?.();
      globalThis.removeEventListener?.('online', resume);
      globalThis.removeEventListener?.('offline', disconnected);
      session.dispose();
    }, 'calendar.watch');
    session.signal.addEventListener('abort', sub.dispose, { once: true });
    globalThis.addEventListener?.('online', resume);
    globalThis.addEventListener?.('offline', disconnected);
    begin();
    return sub;
  }

  return {
    async list(ws: WorkspaceInfo, input: Page = {}) {
      const options = parse(page, input);
      return read(
        ws,
        undefined,
        options.signal,
        ({ calendars, calendarsVersion }, owner) =>
          result(
            calendars,
            options,
            JSON.stringify([owner, 'list', calendarsVersion])
          )
      );
    },
    async events(ws: WorkspaceInfo, input: CalendarRange, raw: Page = {}) {
      const selection = interval(input);
      const options = parse(page, raw);
      return read(
        ws,
        selection,
        options.signal,
        ({ events, eventsVersion, calendarsVersion }, owner) =>
          result(
            events,
            options,
            JSON.stringify([owner, selection, eventsVersion, calendarsVersion])
          )
      );
    },
    onDidChange,
    openSettings: (ws: WorkspaceInfo, raw: Options = {}) =>
      openIntegrationSettings(context, ws, 'calendar', raw),
  };
}
