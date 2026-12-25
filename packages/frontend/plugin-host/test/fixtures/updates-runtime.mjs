import { useSyncExternalStore } from 'react';

// Stands in for runtime.tsx, which needs the whole app around it.
export let host;
// There is no editor here.
export let editor;
export let safeModeHost;
// Only a page with an open document asks for it.
export const editor = undefined;
export function connect(runtime, safe) {
  host = safe ? undefined : runtime;
  safeModeHost = safe ? runtime : undefined;
}
const runtime = () => host ?? safeModeHost;
const revision = () => runtime().revision;
export const usePluginRevision = () =>
  useSyncExternalStore(runtime().updates.subscribe, revision, revision);
