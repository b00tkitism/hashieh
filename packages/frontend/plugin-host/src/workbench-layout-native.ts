import type { DesktopApiService } from '../../core/src/modules/desktop-api';
import type { Workbench } from '../../core/src/modules/workbench/entities/workbench';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import type {
  LayoutAdapter,
  NativeLayout,
  NativePane,
} from './workbench-layout-types';

const stale = () => new PluginError('stale', 'The workbench layout changed');
const unavailable = () =>
  new PluginError('unavailable', 'This layout is unavailable');

type Desktop = Pick<
  DesktopApiService,
  'appInfo' | 'handler' | 'events' | 'commentDrafts'
>;

function needsRebalance(workbench: Workbench) {
  const sizes = workbench.views$.value.map(view => view.size$.value);
  const minimum = sizes.reduce((a, b) => a + b, 0) * 0.2;
  return sizes.some(size => size < minimum);
}

/** Capture paths only at the app boundary. An extension gets a fresh opaque
 * identity for a permitted tab or pane, never a native handle or URL. */
export function createLayoutAdapter(
  workbench: Workbench,
  desktop: Desktop | undefined,
  workspace: string,
  current: () => boolean,
  uncover: () => void
): LayoutAdapter {
  const local = workbench.views$.value;
  const active = workbench.activeView$.value;
  const basename = workbench.basename$.value;
  const foreground = desktop?.appInfo?.viewId ?? 'window';
  const entries = local.map(view => view.history.location);
  const sizes = local.map(view => view.size$.value);
  let snapshot: string | undefined;
  let invalid = false;
  function check() {
    if (
      invalid ||
      !current() ||
      !workbench.routerReady$.value ||
      workbench.basename$.value !== basename ||
      active !== workbench.activeView$.value ||
      workbench.views$.value.length !== local.length ||
      local.some(
        (v, i) =>
          workbench.views$.value[i] !== v ||
          v.history.location !== entries[i] ||
          v.size$.value !== sizes[i]
      )
    )
      throw stale();
  }
  function panes(): NativePane[] {
    const total = sizes.reduce((n, size) => n + size, 0);
    if (!active || !(total > 0) || local.length > 16) throw unavailable();
    return local.map((view, i) => ({
      id: view.id,
      path: view.history.location.pathname,
      active: active === view,
      key: view.history.location.key,
      fraction: sizes[i] / total,
      position: i + 1,
    }));
  }
  async function capture(signal: AbortSignal): Promise<NativeLayout> {
    check();
    if (!desktop)
      return {
        desktop: false,
        tabs: [
          {
            id: foreground,
            active: true,
            pinned: false,
            position: 1,
            panes: panes(),
          },
        ],
      };
    if (!desktop.appInfo?.viewId || basename !== '/workspace/' + workspace)
      throw unavailable();
    const meta = await abortable(signal, desktop.handler.ui.getTabViewsMeta());
    check();
    if (meta.activeWorkbenchId !== foreground) throw unavailable();
    const before = JSON.stringify(meta);
    if (snapshot !== undefined && before !== snapshot) throw stale();
    if (before.length > 1_000_000)
      throw new PluginError('limit', 'Too many workspace views');
    snapshot = before;
    const tabs = meta.workbenches.flatMap((tab, i) => {
      if (tab.basename !== basename || !tab.views.length) return [];
      const own = tab.id === foreground;
      return [
        {
          id: tab.id,
          active: own,
          pinned: tab.pinned === true,
          position: i + 1,
          panes: own
            ? panes()
            : tab.views.map((v, j) => ({
                id: v.id,
                path: v.path?.pathname ?? '',
                active: tab.activeViewIndex === j,
                position: j + 1,
                key: JSON.stringify(v.path),
              })),
        },
      ];
    });
    if (!tabs.some(t => t.active)) throw stale();
    return { desktop: true, tabs };
  }
  return {
    capture,
    check,
    watch(changed) {
      const stop: Array<() => void> = [];
      const dirty = () => {
        invalid = true;
        changed();
      };
      const release = () => {
        for (const off of stop.splice(0)) off();
      };
      try {
        for (const view of local) {
          stop.push(view.history.listen(dirty));
          const sub = view.size$.subscribe(() => {
            if (view.size$.value !== sizes[local.indexOf(view)]) dirty();
          });
          stop.push(() => sub.unsubscribe());
        }
        const views = workbench.views$.subscribe(v => {
          if (v !== local) dirty();
        });
        const focused = workbench.activeView$.subscribe(v => {
          if (v !== active) dirty();
        });
        stop.push(
          () => views.unsubscribe(),
          () => focused.unsubscribe()
        );
        if (desktop)
          stop.push(
            desktop.events.ui.onActiveTabChanged(id => {
              if (id !== foreground) dirty();
            })
          );
        return release;
      } catch (error) {
        release();
        throw error;
      }
    },
    async apply(action, validate, dispatch) {
      if (!desktop || !snapshot) throw unavailable();
      check();
      validate();
      if (
        action.kind === 'close' &&
        !(await desktop.handler.ui.canCloseWorkspacePane())
      )
        throw new PluginError(
          'busy',
          'Save pending work before closing this pane'
        );
      check();
      validate();
      uncover();
      check();
      if (action.kind === 'close' && desktop.commentDrafts.pending)
        throw new PluginError(
          'busy',
          'Save pending comment drafts before closing'
        );
      dispatch();
      if (action.kind === 'tab') {
        const status = await desktop.handler.ui.arrangeWorkspaceTab(
          snapshot,
          foreground,
          action.action
        );
        if (status === 'stale') throw stale();
        if (status === 'busy')
          throw new PluginError(
            'busy',
            'Save pending work before closing this tab'
          );
        if (status !== 'applied') throw unavailable();
        return;
      }
      const index = local.findIndex(v => v.id === action.id);
      if (index < 0) throw stale();
      const pane = local[index];
      switch (action.kind) {
        case 'focus':
          workbench.active(pane);
          break;
        case 'move': {
          const order = [...local];
          order.splice(index, 1);
          const to =
            action.before === null
              ? order.length
              : order.findIndex(v => v.id === action.before);
          if (to < 0) throw stale();
          order.splice(to, 0, pane);
          workbench.views$.next(order);
          workbench.active(active);
          break;
        }
        case 'split':
          if (local.length >= 5)
            throw new PluginError('limit', 'Too many panes');
          workbench.createView(
            index + 1,
            { pathname: pane.history.location.pathname },
            true
          );
          // Keep the existing widths whenever all panes still fit. A split
          // after a resize may otherwise violate the native 20% minimum.
          if (needsRebalance(workbench))
            for (const view of workbench.views$.value) view.setSize(100);
          break;
        case 'resize': {
          const next = local[index + 1];
          if (!next)
            throw new PluginError(
              'invalid',
              'Select the first of two adjacent panes'
            );
          const total = sizes.reduce((a, b) => a + b, 0);
          const pair = pane.size$.value + next.size$.value;
          const size = pair * action.fraction;
          if (size / total < 0.2 || (pair - size) / total < 0.2)
            throw new PluginError(
              'invalid',
              'Each pane needs 20 percent of the window'
            );
          workbench.resize(index, (size - pane.size$.value) / total);
          if (Math.abs(pane.size$.value - size) > 0.0001) throw unavailable();
          break;
        }
        case 'close':
          if (local.length === 1) throw unavailable();
          workbench.close(pane);
          if (workbench.views$.value.includes(pane)) throw unavailable();
          break;
      }
    },
  };
}
