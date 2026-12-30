import type { Host } from './host';
import { Signal } from './lifetime';

/** Fixed at build time. An account, URL or native preference cannot opt out. */
export function isDeployment() {
  return BUILD_CONFIG.deploymentPlugins === true;
}

export const accessRequested = new Signal<void>();

/** Never expose personal permissions from a published or disconnected page. */
export function reviewWorkspace(runtime: Host) {
  const workspace = runtime.binding.displayedWorkspace;
  if (
    !isDeployment() ||
    !runtime.entries.size ||
    !workspace ||
    workspace.openOptions?.isSharedMode ||
    runtime.isShared ||
    runtime.binding.policy?.mode === 'published'
  )
    return;
  return workspace;
}
