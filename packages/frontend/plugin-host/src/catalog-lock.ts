// A plugin toggle can also change the state of its dependents. Share one lock
// across settings windows and server selection. Older webviews still perform
// the saved-approval checks before each change.
export function catalogTransition(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request('affine:plugin-catalog', run) : run();
}
