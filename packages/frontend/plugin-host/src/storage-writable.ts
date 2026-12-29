import { invoke, type Lifetime } from './lifetime';

/** Subscribes to something that can change the answer, until it is undone. */
export type Watch = (changed: () => void) => () => void;

/**
 * `onDidChangeWritable` of a storage. Several signals can fire for one change,
 * some before the binding is consistent again, so compare once, when the host
 * is done, and report only a change.
 */
export function writableChanges(
  lifetime: Lifetime,
  kind: string,
  canWrite: () => boolean,
  watches: Watch[],
  callback: (writable: boolean) => void
) {
  const notify = lifetime.timed(kind, callback);
  let last = canWrite();
  let queued = false;
  let active = true;
  const compare = () => {
    if (queued) {
      return;
    }
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!active || lifetime.disposed) {
        return;
      }
      const next = canWrite();
      if (next !== last) {
        last = next;
        invoke(() => notify(next), 'Write access listener failed');
      }
    });
  };
  const stops = watches.map(watch => watch(compare));
  return lifetime.add(() => {
    active = false;
    stops.forEach(stop => stop());
  }, kind);
}
