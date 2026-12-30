import type { Folder } from './directory-handles';
import { safeName } from './directory-handles';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';

type Observer = {
  observe(folder: Folder, options: { recursive: false }): Promise<void>;
  disconnect(): void;
};
type NativeEntry = { type: string; relativePathComponents: string[] };
type Observe = new (callback: (events: NativeEntry[]) => void) => Observer;

export type FileDetails = { name: string; size: number; lastModified: number };
export function details(file: File): FileDetails {
  return { name: file.name, size: file.size, lastModified: file.lastModified };
}

/** Bounded fallback on devices without change observation. Read attributes,
 * never file contents. A large folder remains browsable via the paged API. */
async function snapshot(folder: Folder, signal: AbortSignal) {
  const files: string[] = [];
  let count = 0;
  for await (const item of folder.values()) {
    signal.throwIfAborted();
    if (++count > 512)
      throw new PluginError('limit', 'Choose a smaller folder to monitor');
    if (item.kind === 'file' && safeName(item.name)) {
      const handle = await folder.getFileHandle(item.name, { create: false });
      const file = await handle.getFile();
      files.push(JSON.stringify(details(file)));
    }
  }
  return files.sort().join('\n');
}

/** Coalesce rapid native events and do not deliver any native path or detail.
 * A quiet watcher also rechecks permission so revocation doesn't need a write. */
export async function watchDirectory(
  folder: Folder,
  signal: AbortSignal,
  validate: () => Promise<void>,
  deliver: () => void,
  stop: (error: unknown) => void
) {
  const Native = (
    globalThis as typeof globalThis & { FileSystemObserver?: Observe }
  ).FileSystemObserver;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observer: Observer | undefined;
  let previous: string | undefined;
  let dirty = false,
    busy = true;
  const cancel = () => {
    clearTimeout(timer);
    observer?.disconnect();
  };
  signal.addEventListener('abort', cancel, { once: true });
  const schedule = () => {
    if (signal.aborted || busy) return;
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        tick().catch(stop);
      },
      dirty ? 350 : 15000
    );
  };
  const measure = () =>
    bounded(() => abortable(signal, snapshot(folder, signal)), 20000);
  const tick = async () => {
    if (signal.aborted) return;
    busy = true;
    let changed = dirty;
    dirty = false;
    await validate();
    if (!observer) {
      const next = await measure();
      changed = next !== previous;
      previous = next;
      await validate();
    }
    signal.throwIfAborted();
    if (changed) deliver();
    busy = false;
    schedule();
  };
  try {
    signal.throwIfAborted();
    if (Native) {
      try {
        const observing = new Native(events => {
          if (signal.aborted) return;
          if (
            events.some(
              event =>
                event.type === 'errored' ||
                (event.type === 'disappeared' &&
                  !event.relativePathComponents?.length)
            )
          ) {
            stop(
              new PluginError(
                'not_found',
                'The selected folder is no longer available'
              )
            );
            return;
          }
          if (dirty) return;
          dirty = true;
          schedule();
        });
        observer = observing;
        const pending = observing.observe(folder, { recursive: false });
        // Some implementations finish registration after disconnect().
        // The outstanding native call must clean up even when this promise
        // has already been abandoned or timed out.
        pending
          .then(() => {
            if (signal.aborted || observer !== observing)
              observing.disconnect();
          })
          .catch(() => {});
        await bounded(() => abortable(signal, pending));
      } catch (error) {
        observer?.disconnect();
        observer = undefined;
        signal.throwIfAborted();
        if (!(error instanceof Error && error.name === 'NotSupportedError'))
          throw error;
      }
    }
    if (!observer) previous = await measure();
    await validate();
    signal.throwIfAborted();
    busy = false;
    schedule();
  } catch (error) {
    cancel();
    throw error;
  }
}
