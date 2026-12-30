import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';

import { AIAppEvents } from '../../provider/ai-app-events';
import type { AIChatRuntime } from './runtime';

/**
 * Initializes and owns the passed runtime for the current React mount.
 */
export function useAIChatRuntime(runtime: AIChatRuntime | null) {
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!runtime) return () => {};
      return runtime.subscribe(listener);
    },
    [runtime]
  );
  const snapshot = useSyncExternalStore(
    subscribe,
    runtime?.getSnapshot ?? (() => null),
    runtime?.getSnapshot ?? (() => null)
  );

  useLayoutEffect(() => {
    if (!runtime) return;
    runtime.attach();
    let accountId = AIAppEvents.userInfo.value?.id ?? null;
    const initialize = () => {
      runtime.dispatch({ type: 'initialize' }).catch(() => {
        console.warn('AI chat initialization failed.');
      });
    };
    const subscription = AIAppEvents.userInfo.subscribe(userInfo => {
      const nextAccountId = userInfo?.id ?? null;
      if (nextAccountId === accountId) return;
      accountId = nextAccountId;
      initialize();
    });
    initialize();
    return () => {
      subscription.unsubscribe();
      runtime.dispose();
    };
  }, [runtime]);

  return snapshot;
}
