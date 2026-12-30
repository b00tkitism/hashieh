import type { EditorHost } from '@blocksuite/affine/std';
import { z } from 'zod';

import { type AccessContext, openAccess } from './access-session';
import { parse, PluginError } from './errors';
import type { Disposable } from './lifetime';
import type { Heading } from './outline-index';
import { pageView } from './outline-view';
import { isDenied } from './read-permission';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type State =
  | { status: 'ready'; heading: Heading | null }
  | { status: 'inactive' | 'offline' | 'permission_denied' | 'unavailable' };
type Listener = (state: State) => void;

export function watchHeadings(
  context: AccessContext,
  current: (
    ws: WorkspaceInfo,
    id: string,
    opts: { signal: AbortSignal }
  ) => Promise<{ heading: Heading | null; version: string }>,
  visible: (host: EditorHost, version: string) => string | null | undefined
) {
  type Follower = { notify: Listener; dispose: () => void; last?: string };
  const { binding } = context.host;
  const { lifetime } = context.entry;
  const groups = new Map<string, ReturnType<typeof start>>();
  function start(ws: WorkspaceInfo, id: string) {
    const controller = new AbortController();
    const session = openAccess(
      context,
      ws,
      ['notes.read'],
      controller.signal,
      true
    );
    const { signal, workspace } = session;
    const followers = new Set<Follower>();
    const name = 'outline:current';
    const cleanups: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active: EditorHost | undefined;
    let clearView: (() => void) | undefined;
    let closed = false;
    let running = false;
    let dirty = false;
    let forced = true;
    let last: { id: string | null; version: string } | undefined;
    const stop = () => {
      if (closed) return;
      closed = true;
      groups.delete(id);
      signal.removeEventListener('abort', stop);
      controller.abort();
      clearTimeout(timer);
      clearView?.();
      for (const remove of cleanups) remove();
      for (const follower of followers) follower.dispose();
      session.dispose();
    };
    const publish = (state: State, version?: string) => {
      const key =
        state.status === 'ready' ? JSON.stringify(state.heading) : state.status;
      last =
        state.status === 'ready' && version
          ? { id: state.heading?.id ?? null, version }
          : undefined;
      // A listener registered by a callback gets its own fresh result.
      const snapshot = Array.from(followers);
      for (const follower of snapshot) {
        if (signal.aborted || closed) break;
        if (!followers.has(follower) || follower.last === key) continue;
        follower.last = key;
        try {
          follower.notify(structuredClone(state));
        } catch {
          /* Logged by the extension lifetime. */
        }
      }
    };
    function schedule() {
      if (closed) return;
      dirty = true;
      if (running || timer !== undefined) return;
      timer = setTimeout(() => {
        refresh().catch(stop);
      }, 60);
    }
    function invalidate() {
      forced = true;
      schedule();
    }
    function connect(host: EditorHost | undefined) {
      if (host === active) return;
      clearView?.();
      active = host;
      forced = true;
      if (!host) return;
      const view = host.ownerDocument.defaultView;
      const observer =
        typeof ResizeObserver === 'function' && host instanceof Element
          ? new ResizeObserver(schedule)
          : undefined;
      observer?.observe(host);
      view?.addEventListener('scroll', schedule, true);
      view?.addEventListener('resize', schedule);
      clearView = () => {
        observer?.disconnect();
        view?.removeEventListener('scroll', schedule, true);
        view?.removeEventListener('resize', schedule);
      };
    }
    async function refresh() {
      running = true;
      dirty = false;
      timer = undefined;
      try {
        session.validate();
        const host = pageView(binding, id);
        connect(host);
        if (!host) {
          publish({ status: 'inactive' });
          return;
        }
        if (isDenied(binding, workspace, id)) {
          publish({ status: 'permission_denied' });
          stop();
          return;
        }
        if (!forced && last && visible(host, last.version) === last.id) return;
        forced = false;
        const result = await current(ws, id, { signal });
        session.validate();
        if (closed || host !== pageView(binding, id) || forced) return;
        if (isDenied(binding, workspace, id)) {
          publish({ status: 'permission_denied' });
          stop();
          return;
        }
        publish({ status: 'ready', heading: result.heading }, result.version);
      } catch (error) {
        if (closed || signal.aborted) return;
        const code = error instanceof PluginError ? error.code : 'unavailable';
        const status =
          code === 'offline' || code === 'permission_denied'
            ? code
            : 'unavailable';
        publish({ status });
        if (status === 'permission_denied' || code === 'not_found') stop();
      } finally {
        running = false;
        if (dirty) schedule();
      }
    }
    cleanups.push(
      binding.activeChanged.subscribe(invalidate),
      binding.viewChanged.subscribe(invalidate),
      binding.accessChanged.subscribe(invalidate),
      binding.changes.subscribe(change => {
        if (change.docId === id) invalidate();
      })
    );
    for (const type of ['offline', 'online']) {
      globalThis.addEventListener?.(type, invalidate);
      cleanups.push(() => globalThis.removeEventListener?.(type, invalidate));
    }
    signal.addEventListener('abort', stop, { once: true });
    return {
      add(callback: Listener, external?: AbortSignal): Disposable {
        session.validate();
        const follower: Follower = {
          notify: lifetime.timed(name, callback),
          dispose: () => sub.dispose(),
        };
        const sub = lifetime.add(() => {
          external?.removeEventListener('abort', follower.dispose);
          followers.delete(follower);
          if (!followers.size) stop();
        }, name);
        external?.addEventListener('abort', follower.dispose, { once: true });
        followers.add(follower);
        invalidate();
        return sub;
      },
    };
  }
  return (
    ws: WorkspaceInfo,
    id: string,
    listener: Listener,
    opts: z.infer<typeof options> = {}
  ) => {
    if (typeof listener !== 'function')
      throw new PluginError('invalid', 'Expected an outline listener');
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    checkId(ws, id);
    binding.require(ws);
    let group = groups.get(id);
    if (!group) {
      group = start({ id: ws.id }, id);
      groups.set(id, group);
    }
    return group.add(listener, signal);
  };
}
