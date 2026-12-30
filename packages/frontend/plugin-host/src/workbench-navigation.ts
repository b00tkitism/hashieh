import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import type { DataContext } from './doc-handle';
import { services } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import { readyMetadata, requireWorkspace } from './metadata-session';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const key = z.string().refine(validId);
const destination = z.union([
  z.object({ kind: z.enum(['all', 'trash', 'tags', 'collections']) }).strict(),
  z.object({ kind: z.enum(['tag', 'collection']), id: key }).strict(),
]);
const sidebar = z.enum(['navigation', 'tools']);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.infer<typeof options>;
export type WorkbenchDestination = z.infer<typeof destination>;
type Sidebar = z.infer<typeof sidebar>;
export type WorkbenchSidebarState = Record<Sidebar, boolean>;

/** One mounted pane, scoped to a single operation. Only this narrow port
 * crosses the boundary between the SDK implementation and app services. */
export interface WorkbenchAdapter {
  watch(invalidate: () => void): () => void;
  check(): void;
  sidebars(): WorkbenchSidebarState;
  open(target: WorkbenchDestination, validate: () => void): void;
  setSidebar(which: Sidebar, visible: boolean, validate: () => void): void;
}

const unavailable = () =>
  new PluginError('unavailable', 'Workbench navigation unavailable');
const stale = () => new PluginError('stale', 'Workbench action expired');
const offline = () =>
  new PluginError('offline', 'Reconnect to confirm workspace access');

function permissions(target?: WorkbenchDestination) {
  switch (target?.kind) {
    case 'tag':
    case 'tags':
      return ['Workspace_Properties_Read'];
    case 'collection':
    case 'collections':
      return ['Workspace_Organize_Read', 'Workspace_Properties_Read'];
    default:
      return [];
  }
}

/** Loading an individual target requires only the workspace metadata tables.
 * Never open a note, evaluate a collection expression or return private names. */
async function resolveTarget(
  data: DataContext,
  session: AccessSession,
  target?: WorkbenchDestination
) {
  if (!target || !('id' in target)) return;
  const docs = services(data, session.workspace);
  await awaitTables(session.signal, async signal => {
    await Promise.all([session.core.ready(signal), docs.ready(signal)]);
  });
  await readyMetadata(session, docs, 5000);
  return {
    docs,
    check() {
      if (
        !(target.kind === 'tag'
          ? docs.hasTag(target.id)
          : session.core.collections.has(target.id))
      )
        throw new PluginError(
          'not_found',
          'This workspace item no longer exists'
        );
    },
  };
}

export {
  destination as workbenchDestination,
  options as workbenchOptions,
  sidebar as workbenchSidebar,
};

/** The SDK and stable commands share one queue per extension. A read-only
 * availability probe cannot supersede an action already awaiting access. */
export function workbenchOperation(data: DataContext, context: AccessContext) {
  const { binding } = data;
  const pending = new Map<string, AbortController>();

  return async function perform<T>(
    ws: WorkspaceInfo,
    input: Options,
    lane: 'route' | Sidebar | undefined,
    commit: (
      adapter: WorkbenchAdapter,
      check: () => void,
      dispatch: () => void
    ) => T,
    target?: WorkbenchDestination,
    probe = false
  ): Promise<T> {
    const { signal: external } = parse<Options>(options, input);
    const controller = new AbortController();
    const session = openAccess(
      context,
      ws,
      !lane
        ? ['workbench.read']
        : target && 'id' in target
          ? ['workbench.navigate', 'notes.read']
          : ['workbench.navigate'],
      external
        ? AbortSignal.any([controller.signal, external])
        : controller.signal,
      true
    );
    const { core, signal } = session;
    const timer = setTimeout(
      () =>
        controller.abort(
          new PluginError('timeout', 'Workbench request timed out')
        ),
      10000
    );
    const stops: Array<() => void> = [];
    try {
      if (lane && !probe) {
        const previous = pending.get(lane);
        pending.set(lane, controller);
        previous?.abort(stale());
      }
      session.validate();
      const bind = binding.workbench;
      if (!bind) throw unavailable();
      const adapter = bind();
      let dispatched = false;
      stops.push(
        adapter.watch(() => {
          if (!dispatched) controller.abort(stale());
        })
      );
      if (binding.waitForNavigation)
        await awaitTables(signal, binding.waitForNavigation);
      const checkCurrent = () => {
        session.validate();
        if (binding.workbench !== bind) throw stale();
        if (!core.local && globalThis.navigator?.onLine === false)
          throw offline();
        adapter.check();
      };
      checkCurrent();
      let generation = 0;
      if (!core.local) {
        const disconnected = () => controller.abort(offline());
        globalThis.addEventListener?.('offline', disconnected);
        stops.push(() =>
          globalThis.removeEventListener?.('offline', disconnected)
        );
        // Both subscriptions must be live before the first permissions query.
        await session.request(
          () =>
            new Promise<void>(ready => {
              stops.push(
                core.access.watchAccess(
                  'workspace.members.changed',
                  () => {
                    generation++;
                  },
                  () => controller.abort(denied()),
                  { ready, offline: disconnected }
                )
              );
            })
        );
        checkCurrent();
      }
      const item = await resolveTarget(data, session, target);
      let started: number;
      let attempts = 0;
      do {
        if (++attempts > 6)
          throw new PluginError('busy', 'Workspace permissions are changing');
        checkCurrent();
        started = generation;
        await requireWorkspace(session, ...permissions(target));
        if (item) await readyMetadata(session, item.docs, 0);
      } while (started !== generation);
      const validate = () => {
        checkCurrent();
        if (started !== generation) throw stale();
        item?.check();
      };
      validate();
      return commit(adapter, validate, () => {
        validate();
        dispatched = true;
      });
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      clearTimeout(timer);
      if (lane && pending.get(lane) === controller) pending.delete(lane);
      for (const stop of stops) stop();
      session.dispose();
      controller.abort();
    }
  };
}

export type WorkbenchOperation = ReturnType<typeof workbenchOperation>;
export function workbenchNavigationAPI(perform: WorkbenchOperation) {
  return {
    async open(
      ws: WorkspaceInfo,
      raw: WorkbenchDestination,
      input: Options = {}
    ) {
      const target = parse<WorkbenchDestination>(destination, raw);
      return perform(
        ws,
        input,
        'route',
        (adapter, validate) => adapter.open(target, validate),
        target
      );
    },
    async sidebars(ws: WorkspaceInfo, input: Options = {}) {
      return perform(ws, input, undefined, adapter => ({
        ...adapter.sidebars(),
      }));
    },
    async setSidebar(
      ws: WorkspaceInfo,
      raw: Sidebar,
      visible: boolean,
      input: Options = {}
    ) {
      const which = parse<Sidebar>(sidebar, raw);
      const show = parse<boolean>(z.boolean(), visible);
      return perform(ws, input, which, (adapter, validate) =>
        adapter.setSidebar(which, show, validate)
      );
    },
  };
}
