// Stands in for runtime.tsx, which needs the whole app around it.
import { useSyncExternalStore } from 'react';

export let host;
export const connect = value => (host = value);
export const usePluginRevision = () =>
  useSyncExternalStore(host.updates.subscribe, () => host.revision);
