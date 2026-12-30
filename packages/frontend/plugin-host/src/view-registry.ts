import { PluginError } from './errors';
import type { Host } from './host';
import { type Disposable, Signal } from './lifetime';
import type { Manifest } from './manifest';
import { type Entry, type Hook, isEnabled, type Mount } from './plugin';
import type { ViewHold } from './unsaved-work';
import {
  checkMap,
  checkParams,
  checkPath,
  type ViewParams,
  viewPath,
  type ViewRoute,
} from './view-routes';

export {
  checkParams,
  readViewPath,
  type ViewParams,
  viewPath,
} from './view-routes';
export type ViewPlace = 'active' | 'beside' | 'new-tab';
export type View = Manifest['contributes']['views'][number];

/** What a view can ask of the page or tab that shows it. */
export type ViewHandle = {
  readonly signal: AbortSignal;
  readonly visible: boolean;
  onDidChangeVisibility(fn: (visible: boolean) => void): Disposable;
  setTitle(title: string): void;
  unsavedWork(label: string): Disposable;
  setRoute(route: ViewRoute, options?: { history?: 'replace' | 'push' }): void;
  setParams(
    params: ViewParams,
    options?: { history?: 'replace' | 'push' }
  ): void;
};
export type ViewProps = {
  route: {
    path: readonly string[];
    signal: AbortSignal;
    unavailable(): void;
  };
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

const viewKey = (pluginId: string, id: string) => `${pluginId}/${id}`;
export const viewTab = (pluginId: string, id: string) =>
  `plugin-view:${viewKey(pluginId, id)}`;

/** What a view asks of the place that shows it. */
export type ViewSite = {
  onTitle: (title: string) => void;
  onParams: (
    params: ViewParams,
    history: 'replace' | 'push',
    path?: string[]
  ) => void;
  onUnavailable?: () => void;
  hold?: (label: string) => ViewHold;
  sidebar?: boolean;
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
    let current: AbortController | undefined;
    let dirty: ViewHold | undefined;
    signal.addEventListener(
      'abort',
      () => {
        current?.abort();
        dirty?.dispose();
      },
      { once: true }
    );
    const checkHistory = (history: string) => {
      if (history !== 'push' && history !== 'replace')
        throw new PluginError('invalid', 'Expected push or replace');
    };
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
      unsavedWork(label: string) {
        if (signal.aborted) throw new PluginError('closed', 'View closed');
        if (typeof label !== 'string' || !label.trim())
          throw new PluginError('invalid', 'Unsaved work needs a label');
        if (!place.current.hold)
          throw new PluginError('unavailable', 'Only main views have history');
        if (dirty?.active)
          throw new PluginError('busy', 'This view already has unsaved work');
        const held = place.current.hold(label);
        dirty = held;
        return { dispose: () => held.dispose() };
      },
      setRoute(route: ViewRoute, { history = 'replace' } = {}) {
        if (signal.aborted) return;
        if (place.current.sidebar)
          throw new PluginError(
            'unavailable',
            'Only main views have addresses'
          );
        checkHistory(history);
        checkMap(route);
        place.current.onParams(
          checkParams(route.params),
          history,
          checkPath(route.path)
        );
      },
      setParams(
        params: ViewParams,
        { history = 'replace' }: { history?: 'replace' | 'push' } = {}
      ) {
        checkHistory(history);
        const values = checkParams(params);
        if (!signal.aborted) {
          place.current.onParams(values, history);
        }
      },
    };
    // Updates preserve the view handle, but invalidate pending work for the
    // previous address. A late denial must never hide the next resource.
    const complete = (next: Record<string, unknown>): ViewProps => {
      current?.abort();
      const request = new AbortController();
      current = request;
      const { path, ...data } = next;
      return {
        ...(data as Omit<ViewProps, 'view' | 'route'>),
        route: {
          path: checkPath(path),
          signal: request.signal,
          unavailable() {
            if (request.signal.aborted) return;
            controller.abort();
            place.current.onTitle('');
            place.current.onUnavailable?.();
          },
        },
        view: handle,
      };
    };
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
  /** Origin selected by the host for workspace links. */
  baseUrl?: () => string;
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
      link: (id: string, route: ViewRoute = {}) => {
        const view = declared(id);
        checkMap(route);
        const workspace = this.host.binding.require();
        if (view.location === 'sidebar')
          throw new PluginError('invalid', 'Only main views have addresses');
        if (workspace.openOptions?.isSharedMode)
          throw new PluginError('unavailable', 'Views do not open here');
        const baseUrl = this.baseUrl?.();
        if (!baseUrl || baseUrl === 'null')
          throw new PluginError('unavailable', 'This workspace has no address');
        const root = '/workspace/' + encodeURIComponent(workspace.id);
        const path = viewPath(
          manifest.id,
          id,
          checkParams(route.params),
          route.path
        );
        return new URL(root + path, baseUrl).href;
      },
      open: (id: string, options: ViewRoute & { at?: ViewPlace } = {}) => {
        const view = declared(id);
        checkMap(options);
        const { params, path, at = 'active' } = options;
        const values = params === undefined ? params : checkParams(params);
        if (view.location === 'sidebar' && path !== undefined)
          throw new PluginError('invalid', 'Only main views have addresses');
        if (!['active', 'beside', 'new-tab'].includes(at)) {
          throw new PluginError('invalid', `Unknown place ${String(at)}`);
        }
        this.open(manifest.id, view, values, at, path);
      },
    };
  }

  /** Without parameters, a sidebar view keeps those it has. */
  open(
    pluginId: string,
    view: View,
    params?: ViewParams,
    at: ViewPlace = 'active',
    path?: readonly string[]
  ) {
    const { binding } = this.host;
    if (binding.require().openOptions?.isSharedMode) {
      throw new PluginError('unavailable', 'Views do not open here');
    }
    if (view.location !== 'sidebar') {
      if (!this.navigate) {
        throw new PluginError('unavailable', 'Views are not ready');
      }
      this.navigate(viewPath(pluginId, view.id, params ?? {}, path), at);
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
