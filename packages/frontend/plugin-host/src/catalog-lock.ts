// A plugin toggle can also change the state of its dependents. Share one lock
// across settings windows and server selection. Older webviews still perform
// the saved-approval checks before each change.
// Downloads can take minutes, so finish them before taking this lock.
export function catalogTransition(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request('affine:plugin-catalog', run) : run();
}

const files = 'affine:plugin-files';

// Hold this from the first download until the approval is saved. Until then
// nothing else shows that the files are in use. Nested calls cannot deadlock,
// because cleanup never queues for the lock.
export function whileUsingFiles<T>(run: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(files, { mode: 'shared' }, run) : run();
}

// Startup never waits for another window's cleanup.
export function unlessCleaningFiles(run: () => Promise<unknown>) {
  const locks = globalThis.navigator?.locks;
  return locks
    ? locks.request(
        files,
        { mode: 'shared', ifAvailable: true },
        async lock => {
          if (lock) {
            await run();
          }
        }
      )
    : run();
}

// Cleanup never waits for a download. The next start tries again.
export function whenFilesUnused(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  return locks
    ? locks.request(files, { ifAvailable: true }, async lock => {
        if (lock) {
          await run();
        }
      })
    : run();
}

// Two windows can find the same unreadable catalog. The second one must not
// delete what the first one saved instead.
export function whileReplacingIndex(run: () => Promise<void>): Promise<void> {
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request('affine:plugin-index', run) : run();
}
