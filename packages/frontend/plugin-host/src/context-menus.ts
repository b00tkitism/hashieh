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
import type { Host } from './host';
import { abortable, awaitTables, bounded } from './lifetime';
import type { Platform } from './manifest';
import { readyMetadata, requireWorkspace } from './metadata-session';
import { checkedRows } from './page-actions-access';
import { isEnabled } from './plugin';
import { validId } from './reviewed-note';
import type { workbenchLayoutAPI } from './workbench-layout';
import { route, withLayout } from './workbench-layout-access';
import type { Tab } from './workbench-layout-types';
import type { WorkspaceInfo } from './workspace';

const menus = z.enum(['folder', 'tag', 'collection', 'sidebar', 'tab']);
const sections = z.enum(['favorites', 'organize', 'tags', 'collections']);
type Node = { menu: 'folder' | 'tag' | 'collection'; id: string };
type Section = { menu: 'sidebar'; section: z.infer<typeof sections> };
type NativeTab = {
  menu: 'tab';
  tabId: string;
  paneId: string;
  path: string;
  basename: string;
};
type NativeTarget = Node | Section | NativeTab;
type Target = { workspaceId: string } & (
  | Node
  | Section
  | { menu: 'tab'; version: string; tab: Tab; paneId: string }
);
type Run = (target: Target, signal: AbortSignal) => void | Promise<void>;
type Snapshot = ReturnType<typeof workbenchLayoutAPI>['tabMenuSnapshot'];

const action = z
  .object({
    menu: menus,
    id: z.string().regex(/^[A-Za-z][\w.-]{0,63}$/),
    title: z
      .string()
      .trim()
      .min(1)
      .max(90)
      .regex(
        /^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]+$/u
      ),
    run: z.custom<Run>(fn => typeof fn === 'function'),
  })
  .strict();
type Action = z.infer<typeof action>;
type Registration = {
  label: string;
  menu: Action['menu'];
  context: AccessContext;
  session: AccessSession;
  run: (at: NativeTarget) => Promise<void>;
  busy: boolean;
};
const registrations = new WeakMap<Host, Map<string, Registration>>();
const stale = () => new PluginError('stale', 'Open the menu again');
const expired = () => new PluginError('closed', 'Menu action expired');
const offline = () =>
  new PluginError('offline', 'Reconnect to confirm workspace access');

function permissions(at: Section | Node) {
  switch (at.menu) {
    case 'folder':
      return ['Workspace_Organize_Read'];
    case 'collection':
      return ['Workspace_Properties_Read', 'Workspace_Organize_Read'];
    case 'tag':
      return ['Workspace_Properties_Read'];
    case 'sidebar':
      return [];
  }
}

function valid(source: Registration) {
  const {
    context: { host, entry },
    session,
  } = source;
  session.validate();
  if (
    !isEnabled(entry.status) ||
    host.entries.get(entry.manifest.id) !== entry ||
    host.binding.workspace !== session.workspace ||
    host.isShared
  )
    throw expired();
}

/** The menu is a native user action. A handler receives only an allowed ID,
 * never a node, collection expression, window handle, URL or native event. */
async function dispatch(
  source: Registration,
  data: DataContext,
  snapshot: Snapshot,
  at: NativeTarget,
  run: Run
) {
  const { context } = source;
  const workspaceId = source.session.workspace.id;
  const controller = new AbortController();
  const pending = AbortSignal.any([controller.signal, source.session.signal]);
  const session = openAccess(
    context,
    { id: workspaceId },
    at.menu === 'sidebar' ? ['workbench.read'] : ['notes.read'],
    pending,
    true
  );
  const { workspace, core, signal } = session;
  const check = () => {
    signal.throwIfAborted();
    valid(source);
    if (!core.local && globalThis.navigator?.onLine === false) throw offline();
  };
  const send = async (info: Target) => {
    check();
    await abortable(signal, Promise.resolve(run(info, signal)));
  };
  const stop: Array<() => void> = [];
  const cancel = () => controller.abort(denied());
  const disconnected = () => controller.abort(offline());
  const call = async () => {
    check();
    if (at.menu === 'tab') {
      if (at.basename !== '/workspace/' + workspaceId) throw stale();
      const { completion } = await withLayout(
        context,
        { id: workspaceId },
        false,
        signal,
        async scope => {
          const layout = await scope.refresh();
          const index = layout.tabs.findIndex(tab => tab.id === at.tabId);
          const tab = layout.tabs[index];
          const selected = tab?.panes.findIndex(
            p => p.id === at.paneId && p.path === at.path
          );
          if (!layout.desktop || !tab || selected === undefined || selected < 0)
            throw stale();
          const ids = tab.panes.flatMap(pane => {
            const id = route(pane)?.docId;
            return id ? [id] : [];
          });
          // Watch the layout until dispatch. Thereafter the command can change
          // panes itself, while the granted documents still need live access.
          await checkedRows(
            context,
            workspaceId,
            ids,
            signal,
            offline => (offline ? disconnected() : cancel()),
            'read',
            () => {}
          );
          const current = await scope.refresh();
          scope.check();
          if (JSON.stringify(current) !== JSON.stringify(layout)) throw stale();
          const exposed = snapshot(scope, current);
          const clicked = exposed.tabs[index];
          return {
            completion: send({
              workspaceId,
              menu: 'tab',
              tab: clicked,
              version: exposed.version,
              paneId: clicked.panes[selected].id,
            }),
          };
        }
      );
      return completion;
    }
    const docs = at.menu === 'sidebar' ? undefined : services(data, workspace);
    const exists = () =>
      at.menu === 'sidebar' ||
      (at.menu === 'folder'
        ? core.folders.hasFolder(at.id)
        : at.menu === 'tag'
          ? docs?.hasTag(at.id)
          : core.collections.has(at.id));
    let generation = 0,
      live = false,
      rechecking = false;
    const authorize = async (initial: boolean) => {
      if (rechecking) return;
      rechecking = true;
      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          const start = generation;
          check();
          await requireWorkspace(session, ...permissions(at));
          if (initial && docs) await readyMetadata(session, docs, 0);
          check();
          if (!exists()) throw stale();
          if (start === generation) return start;
        }
        throw stale();
      } finally {
        rechecking = false;
      }
    };
    const quotaChanged = () => {
      generation++;
      if (live) void authorize(false).catch(cancel);
    };
    if (!core.local) {
      globalThis.addEventListener?.('offline', disconnected);
      stop.push(() =>
        globalThis.removeEventListener?.('offline', disconnected)
      );
      await abortable(
        signal,
        session.request(
          () =>
            new Promise<void>(ready => {
              stop.push(
                core.access.watchAccess(
                  'workspace.members.changed',
                  cancel,
                  cancel,
                  { ready, offline: disconnected, quotaChanged }
                )
              );
            })
        )
      );
    }
    check();
    if (docs) {
      await awaitTables(signal, async pending => {
        await Promise.all([core.ready(pending), docs.ready(pending)]);
      });
      check();
      if (!exists()) throw stale();
      stop.push(
        core.watch(() => {
          if (!exists()) controller.abort(stale());
        })
      );
      await abortable(signal, readyMetadata(session, docs, 5000));
    }
    check();
    const authorized = await authorize(true);
    check();
    if (authorized !== generation || !exists()) throw stale();
    live = true;
    if (at.menu === 'sidebar')
      await send({ workspaceId, menu: 'sidebar', section: at.section });
    else await send({ workspaceId, menu: at.menu, id: at.id });
  };
  try {
    await bounded(call, 30000);
  } finally {
    controller.abort(expired());
    for (const release of stop) release();
    session.dispose();
  }
}

export function contextMenus(
  data: DataContext,
  context: AccessContext,
  snapshot: Snapshot
) {
  const { host, entry } = context;
  return (platform: Platform) => (ws: WorkspaceInfo, input: Action) => {
    const spec = parse<Action>(action, input);
    const { manifest, lifetime } = entry;
    if (spec.menu === 'tab' && platform !== 'desktop')
      throw new PluginError('unavailable', 'The tab menu requires desktop');
    const key = manifest.id + ':' + spec.menu + ':' + spec.id;
    const items = registrations.get(host) ?? new Map<string, Registration>();
    if (items.has(key))
      throw new PluginError('conflict', 'Menu action already registered');
    if (
      items.size >= 64 ||
      [...items.values()].filter(item => item.context.entry === entry).length >=
        16
    )
      throw new PluginError('limit', 'Too many context menu entries');
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      spec.menu === 'sidebar'
        ? ['workbench.read']
        : spec.menu === 'tab'
          ? ['workbench.read', 'notes.read']
          : ['notes.read'],
      end.signal,
      true
    );
    const invoke = lifetime.timed('menu:' + spec.id, spec.run);
    const item: Registration = {
      label: manifest.id + ' · ' + spec.title,
      menu: spec.menu,
      session,
      context,
      busy: false,
      async run(at) {
        valid(item);
        if (item.busy) throw new PluginError('busy', 'Menu action is running');
        if (at.menu !== spec.menu || items.get(key) !== item) throw stale();
        item.busy = true;
        try {
          await dispatch(item, data, snapshot, at, invoke);
        } finally {
          item.busy = false;
        }
      },
    };
    registrations.set(host, items);
    items.set(key, item);
    const sub = lifetime.add(() => {
      session.signal.removeEventListener('abort', sub.dispose);
      items.delete(key);
      end.abort(expired());
      session.dispose();
      host.update();
    }, 'menu-action');
    session.signal.addEventListener('abort', sub.dispose, { once: true });
    host.update();
    return sub;
  };
}

export function contextMenuItems(host: Host, target: NativeTarget) {
  const items = registrations.get(host);
  if (!items?.size || host.isShared) return [];
  const at = { ...target };
  if (at.menu === 'sidebar' && !sections.safeParse(at.section).success)
    return [];
  if ('id' in at && !validId(at.id)) return [];
  const result: { id: string; title: string; run: () => Promise<void> }[] = [];
  for (const [id, item] of items) {
    if (item.menu !== at.menu) continue;
    try {
      valid(item);
    } catch {
      continue;
    }
    if (
      at.menu === 'tab' &&
      at.basename !== '/workspace/' + item.session.workspace.id
    )
      continue;
    let used = false;
    result.push({
      id,
      title: item.label,
      async run() {
        if (used) throw stale();
        used = true;
        return item.run(at);
      },
    });
  }
  return result;
}
