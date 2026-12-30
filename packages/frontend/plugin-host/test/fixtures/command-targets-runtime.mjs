// Stands in for runtime.tsx, which needs the whole app around it.
export let host;
export let editor;
export function connect(runtime, bridge) {
  host = runtime;
  editor = bridge;
}
export const usePluginRevision = () => 0;
