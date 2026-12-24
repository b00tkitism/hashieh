import { PluginError } from './errors';
import type { Host } from './host';
import { type Disposable, Signal } from './lifetime';
import type { Manifest } from './manifest';
import { type Entry, type Hook, isEnabled, type Mount } from './plugin';

export type ViewParams = Record<string, string>;
export type ViewPlace = 'active' | 'beside' | 'new-tab';
export type View = Manifest['contributes']['views'][number];

/** What a view can ask of the page or tab that shows it. */
export type ViewHandle = {
  readonly signal: AbortSignal;
  readonly visible: boolean;
  onDidChangeVisibility(fn: (visible: boolean) => void): Disposable;
  setTitle(title: string): void;
  setParams(
    params: ViewParams,
    options?: { history?: 'replace' | 'push' }
  ): void;
};
export type ViewProps = {
  params: ViewParams;
  workspaceId: string;
  docId?: string;
  view: ViewHandle;
};
export type ViewMount = (el: HTMLElement, props: ViewProps) => Disposable;
export type ViewRegistration = Hook<ViewMount>;

/** A tab beside a note: a sidebar view, or a slot declared for that place. */
export type Panel = {
  tab: string;
  kind: 'view' | 'slot';
  pluginId: string;
  id: string;
  title: string;
  icon?: string;
  keepMounted: boolean;
};

/** Why a view cannot be shown, for its placeholder. */
export type ViewProblem =
  | 'loading'
  | 'missing'
  | 'disabled'
  | 'approval'
  | 'failed'
  | 'reload'
  | 'unknown';

// AFFiNE and its server use the query as well.
const prefix = 'p.';
// Servers and proxies limit an address to about 8,000 characters.
const maxQuery = 4000;
const pattern = /^\/plugin\/([^/]+)\/([^/]+)\/?$/;

const viewKey = (pluginId: string, id: string) => `${pluginId}/${id}`;
export const viewTab = (pluginId: string, id: string) =>
  `plugin-view:${viewKey(pluginId, id)}`;

function query(params: ViewParams) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    search.set(prefix + key, value);
  }
  return search.toString();
}

export function checkParams(params: unknown = {}): ViewParams {
  if (
    typeof params !== 'object' ||
    params === null ||
    Array.isArray(params) ||
    Object.values(params).some(value => typeof value !== 'string')
  ) {
    throw new PluginError('invalid', 'View parameters must be strings');
  }
  const copy = { ...params } as ViewParams;
  if (query(copy).length > maxQuery) {
    throw new PluginError(
      'limit',
      'View parameters are too long. Keep the data in storage and pass its key.'
    );
  }
  return copy;
}

/** What a view asks of the place that shows it. */
export type ViewSite = {
  onTitle: (title: string) => void;
  onParams: (params: ViewParams, history: 'replace' | 'push') => void;
};

export type Shown = { visible: boolean; changed: Signal<boolean> };

// Each mount gets a handle of its own, which ends with it. A call from an
// older one must not reach the view that has replaced it. The test kit uses
// this too, so that a view meets the same rules there.
export function withHandle(
  fn: ViewMount,
  place: { current: ViewSite },
  shown: Shown
): Mount {
  return (el, props) => {
    const controller = new AbortController();
    const { signal } = controller;
    const handle: ViewHandle = {
      signal,
      get visible() {
        return shown.visible;
      },
      onDidChangeVisibility(listener: (visible: boolean) => void): Disposable {
        if (signal.aborted) {
          return { dispose() {} };
        }
        const off = shown.changed.subscribe(listener);
        const dispose = () => {
          off();
          signal.removeEventListener('abort', dispose);
        };
        signal.addEventListener('abort', dispose);
        return { dispose };
      },
      setTitle(title: string) {
        if (!signal.aborted) {
          place.current.onTitle(String(title).slice(0, 200));
        }
      },
      setParams(
        params: ViewParams,
        { history = 'replace' }: { history?: 'replace' | 'push' } = {}
      ) {
        const values = checkParams(params);
        if (!signal.aborted) {
          place.current.onParams(values, history);
        }
      },
    };
    // The place that shows the view makes the rest of the props.
    const complete = (next: Record<string, unknown>) => ({
      ...(next as Omit<ViewProps, 'view'>),
      view: handle,
    });
    let view: ReturnType<ViewMount> & {
      update?: (props: ViewProps) => unknown;
    };
    try {
      view = fn(el, complete(props));
    } catch (error) {
      controller.abort();
      throw error;
    }
    if (typeof view?.dispose !== 'function') {
      controller.abort();
      return view;
    }
    return {
      ...(typeof view.update === 'function' && {
        update: (next: Record<string, unknown>) =>
          view.update?.(complete(next)),
      }),
      dispose() {
        controller.abort();
        view.dispose();
      },
    };
  };
}

/** The address of a main view below its workspace. */
export function viewPath(pluginId: string, id: string, params: ViewParams) {
  const search = query(params);
  return `/plugin/${pluginId}/${id}${search && '?' + search}`;
}

export function readViewPath(pathname: string, search: string) {
  const [, pluginId, id] = pattern.exec(pathname) ?? [];
  if (!pluginId || !id) {
    return;
  }
  const params: ViewParams = Object.fromEntries(
    [...new URLSearchParams(search)].flatMap(([key, value]) =>
      key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : []
    )
  );
  return { pluginId, id, params };
}

export class ViewRegistry {
  private readonly mounts = new Map<string, ViewRegistration>();
  /**
   * What sidebar views were opened with or have set, until a reload. Each pane
   * of a split view has a sidebar of its own; mobile has one sheet.
   */
  private panels = new WeakMap<
    object,
    Map<string, { params: ViewParams; title?: string }>
  >();
  /** Core opens an address below the workspace. */
  navigate?: (path: string, at: ViewPlace) => void;
  /** Opens another note where no workbench does it, as on a published page. */
  openNote?: (
    docId: string,
    blockId?: string,
    mode?: 'page' | 'edgeless'
  ) => void;
  /** Core shows the tab beside the note in use, or throws. Returns the pane. */
  showTab?: (tab: string) => object | undefined;
  /** The tab that the mobile sheet should show. */
  readonly requested = new Signal<string>();

  constructor(private readonly host: Host) {
    // The parameters can name a note of the workspace they were made in.
    host.binding.closed.subscribe(() => {
      this.panels = new WeakMap();
    });
  }

  context(entry: Entry, check: () => void) {
    const { manifest, lifetime } = entry;
    const declared = (id: string) => {
      check();
      const view = manifest.contributes.views.find(view => view.id === id);
      if (!view) {
        throw new PluginError('invalid', `Undeclared view ${id}`);
      }
      return view;
    };
    return {
      register: (id: string, fn: ViewMount) => {
        declared(id);
        const key = viewKey(manifest.id, id);
        if (this.mounts.has(key)) {
          throw new PluginError('invalid', `Duplicate view ${id}`);
        }
        this.mounts.set(key, {
          owner: entry,
          fn: lifetime.timed(`view:${id.slice(0, 150)}`, fn),
        });
        this.host.update();
        return lifetime.add(() => {
          this.mounts.delete(key);
          this.host.update();
        }, 'view');
      },
      open: (
        id: string,
        { params, at = 'active' }: { params?: ViewParams; at?: ViewPlace } = {}
      ) => {
        const view = declared(id);
        const values = params === undefined ? params : checkParams(params);
        if (!['active', 'beside', 'new-tab'].includes(at)) {
          throw new PluginError('invalid', `Unknown place ${String(at)}`);
        }
        this.open(manifest.id, view, values, at);
      },
    };
  }

  /** Without parameters, a sidebar view keeps those it has. */
  open(
    pluginId: string,
    view: View,
    params?: ViewParams,
    at: ViewPlace = 'active'
  ) {
    const { binding } = this.host;
    if (binding.require().openOptions?.isSharedMode) {
      throw new PluginError('unavailable', 'Views do not open here');
    }
    if (view.location !== 'sidebar') {
      if (!this.navigate) {
        throw new PluginError('unavailable', 'Views are not ready');
      }
      this.navigate(viewPath(pluginId, view.id, params ?? {}), at);
      return;
    }
    if (!binding.activeDocId || !this.showTab) {
      throw new PluginError('unavailable', 'Open a note first');
    }
    const tab = viewTab(pluginId, view.id);
    const pane = this.showTab(tab);
    if (params) {
      this.setPanel(tab, { params }, pane);
    }
  }

  panel(tab: string, pane: object = this) {
    return this.panels.get(pane)?.get(tab);
  }

  setPanel(
    tab: string,
    change: { params?: ViewParams; title?: string },
    pane: object = this
  ) {
    const panels = this.panels.get(pane) ?? new Map();
    this.panels.set(pane, panels);
    panels.set(tab, { params: {}, ...panels.get(tab), ...change });
    this.host.update();
  }

  /** What plugins put beside a note, before they start. */
  listPanels(pane?: object): Panel[] {
    return this.enabled().flatMap(({ manifest }) => {
      const { id: pluginId, icon, contributes } = manifest;
      return [
        ...contributes.slots.flatMap(({ id, slot, title }): Panel[] =>
          slot === 'doc.sidebar'
            ? [
                {
                  tab: `plugin-slot:${viewKey(pluginId, id)}`,
                  kind: 'slot',
                  pluginId,
                  id,
                  title,
                  icon,
                  keepMounted: false,
                },
              ]
            : []
        ),
        ...contributes.views.flatMap((view): Panel[] => {
          const tab = viewTab(pluginId, view.id);
          return view.location === 'sidebar'
            ? [
                {
                  tab,
                  kind: 'view',
                  pluginId,
                  id: view.id,
                  title: this.panel(tab, pane)?.title || view.title,
                  icon: view.icon ?? icon,
                  keepMounted: !!view.keepMounted,
                },
              ]
            : [];
        }),
      ];
    });
  }

  listMain() {
    return this.enabled().flatMap(({ manifest }) =>
      manifest.contributes.views
        .filter(view => view.location !== 'sidebar')
        .map(view => ({
          pluginId: manifest.id,
          view,
          icon: view.icon ?? manifest.icon,
        }))
    );
  }

  private enabled() {
    return [...this.host.entries.values()].filter(({ status }) =>
      isEnabled(status)
    );
  }

  /** What to show for an address, which can be old or from someone else. */
  find(pluginId: string, id: string) {
    const entry = this.host.entries.get(pluginId);
    const view = entry?.manifest.contributes.views.find(view => view.id === id);
    const registration = this.mounts.get(viewKey(pluginId, id));
    return {
      name: entry?.manifest.name ?? pluginId,
      reason: entry?.reason,
      view,
      icon: view?.icon ?? entry?.manifest.icon,
      registration,
      problem: registration ? undefined : problem(entry, view),
      retry: entry?.unread
        ? () => this.host.activate(pluginId).catch(() => {})
        : undefined,
    };
  }
}

function problem(
  entry: Entry | undefined,
  view: View | undefined
): ViewProblem {
  if (!entry) {
    return 'missing';
  }
  const { status, source } = entry;
  if (status === 'pending reload') {
    return 'reload';
  }
  if (!source.installed) {
    return source.updateFrom ? 'approval' : 'missing';
  }
  if (status === 'failed' || status === 'blocked' || entry.unread) {
    return 'failed';
  }
  if (status === 'disabled') {
    return entry.reason ? 'failed' : 'disabled';
  }
  // An active plugin has had its chance to register the view.
  return !view || status === 'active' ? 'unknown' : 'loading';
}
