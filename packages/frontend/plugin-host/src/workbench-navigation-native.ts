import type { AppSidebar } from '../../core/src/modules/app-sidebar/entities/app-sidebar';
import type { Workbench } from '../../core/src/modules/workbench/entities/workbench';
import { PluginError } from './errors';
import type {
  WorkbenchAdapter,
  WorkbenchDestination,
  WorkbenchSidebarState,
} from './workbench-navigation';

const stale = () =>
  new PluginError('stale', 'The active workspace view changed');
const unavailable = () =>
  new PluginError('unavailable', 'Workbench navigation unavailable');

/** Use native route builders exclusively. The expected path stays here to
 * avoid duplicate history entries and to detect a blocked page transition. */
function route(workbench: Workbench, target: WorkbenchDestination) {
  switch (target.kind) {
    case 'all':
      return { path: '/all', open: () => workbench.openAll() };
    case 'trash':
      return { path: '/trash', open: () => workbench.openTrash() };
    case 'tags':
      return { path: '/tag', open: () => workbench.openTags() };
    case 'collections':
      return { path: '/collection', open: () => workbench.openCollections() };
    case 'tag':
      return {
        path: '/tag/' + target.id,
        open: () => workbench.openTag(target.id),
      };
    case 'collection':
      return {
        path: '/collection/' + target.id,
        open: () => workbench.openCollection(target.id),
      };
  }
}

/** Capture one active pane and history entry before any authorization wait.
 * Buttons on mobile use the same routes. There are no persistent sidebars. */
export function createWorkbenchAdapter(
  workbench: Workbench,
  sidebar: AppSidebar | undefined,
  current: () => boolean,
  uncover: () => void
): WorkbenchAdapter {
  const view = workbench.activeView$.value;
  if (!view) throw unavailable();
  const location = view.history.location;
  let dispatched = false;
  const check = () => {
    if (
      !current() ||
      !workbench.routerReady$.value ||
      workbench.activeView$.value !== view ||
      view.history.location !== location
    )
      throw stale();
  };
  const state = (): WorkbenchSidebarState => {
    if (!sidebar)
      throw new PluginError(
        'unavailable',
        'This layout has no persistent sidebars'
      );
    return {
      navigation: sidebar.open$.value,
      tools: workbench.sidebarOpen$.value ?? false,
    };
  };
  const before = sidebar && state();
  const prepare = (validate: () => void) => {
    check();
    validate();
    uncover();
    // Closing a palette can run listeners, even before the next microtask.
    check();
    validate();
  };
  return {
    check,
    watch(invalidate) {
      // A history Back can restore the same Location object. Observing each
      // transition also catches a switch to another pane and right back.
      const changed = () => {
        if (!dispatched) invalidate();
      };
      const stop = view.history.listen(changed);
      try {
        const active = workbench.activeView$.subscribe(next => {
          if (next !== view) changed();
        });
        return () => {
          active.unsubscribe();
          stop();
        };
      } catch (error) {
        stop();
        throw error;
      }
    },
    open(target, validate) {
      const destination = route(workbench, target);
      prepare(validate);
      if (location.pathname === destination.path) return;
      dispatched = true;
      destination.open();
      if (view.history.location.pathname !== destination.path)
        throw new PluginError('unavailable', 'The page did not open');
    },
    sidebars() {
      check();
      return state();
    },
    setSidebar(which, visible, validate) {
      check();
      if (!sidebar || !before) throw unavailable();
      const unchanged = () => {
        validate();
        if (sidebar.resizing$.value)
          throw new PluginError('busy', 'Finish resizing the sidebar');
        if (state()[which] !== before[which]) throw stale();
      };
      unchanged();
      if (before[which] === visible) return;
      prepare(unchanged);
      dispatched = true;
      if (which === 'navigation') sidebar.setOpen(visible);
      else workbench.setSidebarOpen(visible);
      if (state()[which] !== visible)
        throw new PluginError(
          'unavailable',
          'Sidebar visibility did not change'
        );
    },
  };
}
