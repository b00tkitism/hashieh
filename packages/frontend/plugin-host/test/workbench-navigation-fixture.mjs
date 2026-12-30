import { BehaviorSubject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'workbench.read',
  navigate = 'workbench.navigate',
  notes = 'notes.read',
  write = 'workspace.write';
function native() {
  const calls = [];
  const listeners = new Set();
  const pane = {
    history: {
      location: { pathname: '/start' },
      listen(callback) {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    },
  };
  const change = location => {
    pane.history.location = location;
    for (const listener of listeners) listener({ location });
  };
  const state = { mobile: false, blocked: false, current: true };
  const open = (method, pathname, id) => {
    calls.push({ method, id });
    if (!state.blocked) change({ pathname });
  };
  const sidebar = {
    open$: { value: true },
    resizing$: { value: false },
    setOpen(visible) {
      this.open$.value = visible;
      calls.push({ sidebar: 'navigation', visible });
    },
  };
  const bench = {
    activeView$: new BehaviorSubject(pane),
    routerReady$: { value: true },
    sidebarOpen$: { value: false },
    open: pathname => open('direct', pathname),
    openAll: () => open('all', '/all'),
    openTrash: () => open('trash', '/trash'),
    openTags: () => open('tags', '/tag'),
    openCollections: () => open('collections', '/collection'),
    openCollection: id => open('collection', '/collection/' + id, id),
    openTag: id => open('tag', '/tag/' + id, id),
    setSidebarOpen(visible) {
      this.sidebarOpen$.value = visible;
      calls.push({ sidebar: 'tools', visible });
    },
  };
  const bind = () =>
    app.createWorkbenchAdapter(
      bench,
      state.mobile ? undefined : sidebar,
      () => state.current,
      () => state.uncover?.()
    );
  return { calls, pane, state, sidebar, bench, bind, listeners, change };
}

export async function setupWorkbench(
  t,
  cloud = false,
  capabilities = [read, navigate, notes, write],
  options = {}
) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities },
    ...options,
  });
  const { ctx, ws, host, server } = page;
  const { binding } = host;
  const ui = native();
  binding.workbench = ui.bind;
  server.realtime.subscribe = name => {
    const topic = page.topic(name);
    queueMicrotask(() => topic.next({ type: 'ready' }));
    return topic;
  };
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.toSorted(),
    hasMore: false,
  });
  const entry = host.entries.get(plugin);
  const grant = (name, value) => host.grants.set(entry, [name], value);
  const api = ctx.workbench;
  const open = (destination, options) => api.open(ws, destination, options);
  const sidebars = options => api.sidebars(ws, options);
  const set = (name, visible, options) =>
    api.setSidebar(ws, name, visible, options);
  return { ...page, binding, entry, ui, grant, api, open, sidebars, set };
}
