import type { AppSidebar } from '../../core/src/modules/app-sidebar/entities/app-sidebar';
import type { Workbench } from '../../core/src/modules/workbench/entities/workbench';
import { PluginError } from './errors';

export type NativeCommandId =
  | 'workbench.open.v1'
  | 'workbench.sidebar.v1'
  | 'workbench.sidebarState.v1'
  | 'workbench.search.v1';

interface NativeCommandServices {
  workbench: Workbench;
  /** Both absent on mobile, where Search has its own native page. */
  sidebar?: AppSidebar;
  palette?: {
    state(): 'closed' | 'search' | 'other';
    open(): void;
  };
  canUncover(): boolean;
  uncover(): void;
}

const unavailable = () =>
  new PluginError('unavailable', 'This command is unavailable here');

/** Use native services directly. A palette registration (including one from
 * another extension) with a similar name cannot intercept a stable command. */
export function createNativeCommandAdapter({
  workbench,
  sidebar,
  palette,
  canUncover,
  uncover,
}: NativeCommandServices) {
  const check = (id: NativeCommandId) => {
    if (!workbench.routerReady$.value || !workbench.activeView$.value)
      throw unavailable();
    if (id === 'workbench.sidebarState.v1') {
      if (!sidebar) throw unavailable();
      return;
    }
    if (!canUncover()) throw unavailable();
    if (id === 'workbench.sidebar.v1') {
      if (!sidebar) throw unavailable();
      if (sidebar.resizing$.value)
        throw new PluginError('busy', 'Finish resizing the sidebar');
    }
    if (id === 'workbench.search.v1' && palette?.state() === 'other') {
      throw new PluginError('busy', 'Finish the current search first');
    }
  };
  return {
    check,
    search(validate: () => void, dispatch: () => void) {
      check('workbench.search.v1');
      validate();
      const pane = workbench.activeView$.value;
      if (!pane) throw unavailable();
      // Uncovering hides the desktop palette, including an active query.
      if (palette?.state() === 'search') return;
      uncover();
      check('workbench.search.v1');
      validate();
      if (palette) {
        if (palette.state() === 'search') return;
        dispatch();
        palette.open();
        if (palette.state() !== 'search') throw unavailable();
      } else {
        // A plugin sheet can cover an existing mobile search. Dismiss it,
        // revalidate, then preserve the query and history on that page.
        if (pane.history.location.pathname === '/search') return;
        dispatch();
        workbench.open('/search');
        if (pane.history.location.pathname !== '/search') throw unavailable();
      }
    },
  };
}

export type NativeCommandAdapter = ReturnType<
  typeof createNativeCommandAdapter
>;
