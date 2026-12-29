import { clipboardAPI } from './clipboard';
import type { clipboardTransferAPI } from './clipboard-transfer';
import { PluginError } from './errors';
import { abortable, invoke, type Lifetime } from './lifetime';
import {
  callSignals,
  platformCall,
  platformError,
  readSource,
} from './platform-call';
import type { Options } from './plugin';

type SaveOptions = {
  signal?: AbortSignal;
  onProgress?: (done: number) => void;
};

function fileName(name: string) {
  const clean = name.replace(/[/\\:*?"<>|]|\p{Cc}/gu, '_').trim();
  if (!clean || clean === '.' || clean === '..') {
    throw new PluginError('invalid', 'Expected a file name');
  }
  return clean;
}

/** The test kit also runs plugins without a page. */
function needPage() {
  if (typeof document === 'undefined') {
    throw new PluginError('unavailable', 'Files need a page');
  }
}

function chooseFiles(
  signal: AbortSignal,
  configure: (input: HTMLInputElement) => void
) {
  return new Promise<File[]>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.hidden = true;
    configure(input);
    const cleanup = () => {
      signal.removeEventListener('abort', abort);
      input.remove();
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
    input.onchange = () => {
      const files = Array.from(input.files ?? []);
      cleanup();
      resolve(files);
    };
    input.oncancel = () => {
      cleanup();
      resolve([]);
    };
    try {
      document.body.append(input);
      // WebKit exposes showPicker but can silently skip file selection.
      input.click();
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}

function fileWriter(lifetime: Lifetime, handle: FileSystemFileHandle) {
  const controller = new AbortController();
  const subscription = lifetime.add(() => controller.abort(), 'file-writer');
  let last: Promise<unknown> = Promise.resolve();

  async function replace(data: Blob, signal: AbortSignal) {
    signal.throwIfAborted();
    const reader = data.stream().getReader();
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    try {
      // Browsers write to a temporary file. Closing the stream puts it in
      // place, aborting discards it. This does not use pipeTo(), which hides
      // whether the source or the target failed.
      writer = (await handle.createWritable()).getWriter();
      while (true) {
        const read = readSource(reader.read());
        const { done, value } = await abortable(signal, read);
        if (done) {
          break;
        }
        await writer.write(value);
      }
      signal.throwIfAborted();
      await writer.close();
    } catch (error) {
      reader.cancel().catch(() => {});
      await writer?.abort().catch(() => {});
      if (signal.aborted) {
        throw signal.reason;
      }
      // Chromium's safety check of the finished file fails with AbortError.
      throw error instanceof Error && error.name === 'AbortError'
        ? new PluginError('permission_denied', error.message, { cause: error })
        : platformError(error);
    }
  }

  return {
    name: handle.name,
    async write(data: Blob, options: { signal?: AbortSignal } = {}) {
      lifetime.assertActive();
      if (controller.signal.aborted) {
        throw new PluginError('closed', 'The file is closed');
      }
      const signal = options.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;
      // Two open streams would let the slower, older write win.
      const result = last.then(() => replace(data, signal));
      last = result.catch(() => {});
      await result;
    },
    dispose: subscription.dispose,
  };
}

async function noSelection(): Promise<never> {
  throw new PluginError('unavailable', 'No active workspace');
}

export function platformFiles(
  lifetime: Lifetime,
  // Only the Android and iOS apps pass this. Their web views ignore download
  // links and have no working dialogs for folders or for saving.
  nativeSave?: Options['nativeSave'],
  transfer: ReturnType<typeof clipboardTransferAPI> = {
    requestCopySelection: noSelection,
    requestCopyBlocks: noSelection,
  }
) {
  return {
    clipboard: { ...clipboardAPI(lifetime), ...transfer },
    files: {
      async pick(
        options: {
          accept?: string[];
          multiple?: boolean;
          signal?: AbortSignal;
        } = {}
      ) {
        lifetime.assertActive();
        needPage();
        return chooseFiles(callSignals(lifetime, options.signal), input => {
          input.accept = options.accept?.join(',') ?? '';
          input.multiple = options.multiple ?? false;
        });
      },
      async pickDirectory(options: { signal?: AbortSignal } = {}) {
        lifetime.assertActive();
        needPage();
        const signal = callSignals(lifetime, options.signal);
        if (nativeSave || !('webkitdirectory' in HTMLInputElement.prototype)) {
          return 'unsupported' as const;
        }
        const files = await chooseFiles(signal, input => {
          input.webkitdirectory = true;
        });
        return files.map(file => ({
          path: file.webkitRelativePath || file.name,
          file,
        }));
      },
      async save(name: string, data: Blob, options: SaveOptions = {}) {
        lifetime.assertActive();
        const filename = fileName(name);
        const signal = callSignals(lifetime, options.signal);
        if (nativeSave) {
          const { onProgress } = options;
          const work = nativeSave(data, filename, {
            signal,
            onProgress:
              onProgress &&
              (done => invoke(() => onProgress(done), 'Save progress failed')),
          }).catch(error => {
            const known = platformError(error);
            throw signal.aborted || known instanceof PluginError
              ? known
              : new PluginError(
                  'unavailable',
                  error instanceof Error ? error.message : String(error),
                  { cause: error }
                );
          });
          const result = await platformCall(lifetime, work, signal);
          if (!result) {
            return 'started' as const;
          }
          return result.saved ? ('saved' as const) : ('cancelled' as const);
        }
        needPage();
        const link = document.createElement('a');
        link.download = filename;
        const url = URL.createObjectURL(data);
        link.href = url;
        const cleanup = lifetime.add(() => {
          clearTimeout(timer);
          URL.revokeObjectURL(url);
        }, 'host:download');
        const timer = setTimeout(cleanup.dispose, 10000);
        try {
          link.click();
        } catch (error) {
          cleanup.dispose();
          throw error;
        }
        return 'started' as const;
      },
      async openForWrite(name: string, options: { signal?: AbortSignal } = {}) {
        lifetime.assertActive();
        const suggestedName = fileName(name);
        const signal = callSignals(lifetime, options.signal);
        const { showSaveFilePicker } = (
          typeof window === 'undefined' ? {} : window
        ) as {
          showSaveFilePicker?: (options: {
            suggestedName: string;
          }) => Promise<FileSystemFileHandle>;
        };
        if (nativeSave || !showSaveFilePicker) {
          return 'unsupported' as const;
        }
        try {
          const handle = await platformCall(
            lifetime,
            showSaveFilePicker.call(window, { suggestedName }),
            signal
          );
          return fileWriter(lifetime, handle);
        } catch (error) {
          if (
            !signal.aborted &&
            error instanceof Error &&
            error.name === 'AbortError'
          ) {
            return 'cancelled' as const;
          }
          throw error;
        }
      },
      async share(name: string, data: Blob) {
        lifetime.assertActive();
        const files = [new File([data], fileName(name), { type: data.type })];
        if (!navigator.share || !navigator.canShare?.({ files })) {
          return 'unsupported' as const;
        }
        try {
          await navigator.share({ files });
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') {
            return 'cancelled' as const;
          }
          throw platformError(error);
        }
        lifetime.assertActive();
        return 'shared' as const;
      },
    },
  };
}
