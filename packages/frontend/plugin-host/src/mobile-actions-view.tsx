import { useI18n } from '@affine/i18n';
import { useLayoutEffect, useReducer, useSyncExternalStore } from 'react';

import {
  mobileActions,
  mobileRegistry,
  type MobileSurface,
} from './mobile-actions';
import { host, usePluginRevision } from './runtime';
import { notify } from './ui';

const empty = () => () => {};
const zero = () => 0;

export function usePluginMobileActions(
  surface: MobileSurface,
  workspaceId: string,
  docId?: string
) {
  usePluginRevision();
  const t = useI18n();
  const runtime = host;
  // React may hide a cached mobile route and disconnect its subscriptions.
  // Read the latest revision when it returns, including removals while hidden.
  const registry = runtime && mobileRegistry(runtime);
  useSyncExternalStore(
    registry?.changed.subscribe ?? empty,
    registry?.snapshot ?? zero,
    zero
  );
  const [, refresh] = useReducer(value => value + 1, 0);
  useLayoutEffect(() => {
    if (!runtime) return;
    const { binding, actions } = runtime;
    const stops = [
      binding.accessChanged.subscribe(refresh),
      binding.changes.subscribe(change => {
        if (change.docId === docId) refresh();
      }),
    ];
    if (surface === 'selection')
      stops.push(actions.selectionChanged.subscribe(refresh));
    return () => {
      for (const stop of stops) stop();
    };
  }, [runtime, surface, docId]);
  if (!runtime) return [];
  return mobileActions(runtime, surface, workspaceId, docId).map(item => ({
    key: item.key,
    title: item.title,
    owner: item.owner,
    disabled: item.disabled,
    valid: item.valid,
    run() {
      item.run().catch(() => {
        if (runtime.binding.workspace?.id === workspaceId)
          notify(t['com.affine.plugins.action-unavailable']());
      });
    },
  }));
}
