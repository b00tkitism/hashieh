import { useLiveData } from '@toeverything/infra';
import type { Location } from 'history';
import { useCallback, useEffect, useRef } from 'react';
// oxlint-disable-next-line no-restricted-imports
import {
  type BlockerFunction,
  useBlocker,
  useLocation,
  useNavigate,
} from 'react-router-dom';

import type { Workbench } from '../entities/workbench';
import { blockBrowserNavigation } from './leave-guard';

/**
 * This hook binds the workbench to the browser router.
 * It listens to the active view and updates the browser location accordingly.
 * It also listens to the browser location and updates the active view accordingly.
 *
 * The history of the active view and the browser are two different stacks.
 *
 * In the browser, we use browser history as the criterion, and view history is not very important.
 * So our synchronization strategy is as follows:
 *
 * 1. When the active view history changed, we update the browser history, based on the update action.
 *    - If the update action is PUSH, we navigate to the new location.
 *    - If the update action is REPLACE, we replace the current location.
 * 2. When the browser location changed, we update the active view history just in PUSH action.
 * 3. To avoid infinite loop, we add a state to the location to indicate the source of the change.
 */
export function useBindWorkbenchToBrowserRouter(
  workbench: Workbench,
  basename: string
) {
  const navigate = useNavigate();
  const browserLocation = useLocation();

  const view = useLiveData(workbench.activeView$);

  // Ask before the browser changes the address. The inner history takes care
  // of workbench navigation, including the subsequent browser mirror.
  const blocker = useBlocker(
    useCallback<BlockerFunction>(
      ({ nextLocation }) =>
        nextLocation.state !== 'fromView,' + view.history.location.key &&
        blockBrowserNavigation(view.history),
      [view]
    )
  );
  useEffect(() => {
    if (blocker.state === 'blocked') blocker.reset();
  }, [blocker]);

  const mirror = useCallback(
    (location: Location, replace: boolean) => {
      const target = viewLocationToBrowserLocation(
        location,
        basename,
        browserLocation.search
      );
      Promise.resolve(
        navigate(target, {
          state: 'fromView,' + target.key,
          replace,
        })
      ).catch(console.error);
    },
    [basename, browserLocation.search, navigate]
  );

  useEffect(() => {
    return view.history.listen(({ action, location }) => {
      // The pane and browser stacks are independent. Browser POPs arrive below.
      if (action !== 'POP')
        mirror(
          location,
          action === 'REPLACE' || location.state === 'fromBrowser'
        );
    });
  }, [mirror, view]);

  const active = useRef(view);
  useEffect(() => {
    const previous = active.current;
    active.current = view;
    const newLocation = browserLocationToViewLocation(
      browserLocation,
      basename
    );
    if (newLocation === null) {
      return;
    }
    // On a pane switch the URL still describes the old pane. Mirroring
    // that stale address into a surviving pane would overwrite its route.
    if (
      previous !== view &&
      newLocation.state === 'fromView,' + previous.history.location.key &&
      (newLocation.pathname.startsWith('/plugin/') ||
        view.history.location.pathname.startsWith('/plugin/'))
    ) {
      mirror(view.history.location, true);
      return;
    }
    if (
      typeof newLocation.state === 'string' &&
      newLocation.state.startsWith('fromView')
    ) {
      const fromViewKey = newLocation.state.substring('fromView,'.length);
      if (fromViewKey === view.location$.value.key) {
        return;
      } else {
        const target = view.history.entries.findIndex(
          entry => entry.key === fromViewKey
        );
        if (target !== -1) {
          const now = view.history.index;
          const delta = target - now;
          view.history.go(delta);
          return;
        }
      }
    }
    view.history.push(newLocation, 'fromBrowser');
  }, [basename, browserLocation, mirror, view]);

  // The mobile header has its own stack. Traverse browser history only for
  // a mirrored push with the same previous destination in this workspace.
  return useCallback(
    (source: string) => {
      const { history } = view;
      const prior = history.entries[history.index - 1];
      if (
        !prior ||
        history.createHref(prior) !== source ||
        history.location.state === 'fromBrowser' ||
        browserLocation.state !== 'fromView,' + history.location.key
      )
        return false;
      Promise.resolve(navigate(-1)).catch(console.error);
      return true;
    },
    [browserLocation.state, navigate, view]
  );
}

function browserLocationToViewLocation(
  location: Location,
  basename: string
): Location | null {
  if (!location.pathname.startsWith(basename)) {
    return null;
  }
  return {
    ...location,
    pathname: location.pathname.slice(basename.length),
  };
}

function preserveWorkspaceContextSearch(
  nextSearch: string,
  currentSearch: string
) {
  const nextParams = new URLSearchParams(nextSearch);
  const currentParams = new URLSearchParams(currentSearch);
  const currentFlavour = currentParams.get('flavour');
  const nextFlavour = nextParams.get('flavour');

  if (
    !nextParams.has('flavour') &&
    !nextParams.has('server') &&
    currentFlavour
  ) {
    nextParams.set('flavour', currentFlavour);
  }

  const resolvedNextFlavour = nextParams.get('flavour');
  const shouldPreserveServer =
    resolvedNextFlavour !== 'local' &&
    (!nextFlavour || !currentFlavour || nextFlavour === currentFlavour);
  const currentServer = currentParams.get('server');
  if (!nextParams.has('server') && currentServer && shouldPreserveServer) {
    nextParams.set('server', currentServer);
  }

  const search = nextParams.toString();
  return search ? `?${search}` : '';
}

function viewLocationToBrowserLocation(
  location: Location,
  basename: string,
  currentSearch: string
): Location {
  return {
    ...location,
    pathname: `${basename}${location.pathname}`,
    search: preserveWorkspaceContextSearch(location.search, currentSearch),
  };
}
