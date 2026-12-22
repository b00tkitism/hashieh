import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import type { Options } from './plugin';

function fileName(name: string) {
  const clean = name.replace(/[/\\:*?"<>|]|\p{Cc}/gu, '_').trim();
  if (!clean || clean === '.' || clean === '..') {
    throw new PluginError('invalid', 'Expected a file name');
  }
  return clean;
}

export function platformFiles(
  lifetime: Lifetime,
  nativeSave?: Options['nativeSave']
) {
  return {
    clipboard: {
      async writeText(value: string) {
        lifetime.assertActive();
        if (!navigator.clipboard?.writeText) {
          throw new PluginError('unavailable', 'Clipboard unavailable');
        }
        await navigator.clipboard.writeText(value);
        lifetime.assertActive();
      },
      async readText() {
        lifetime.assertActive();
        if (!navigator.clipboard?.readText) {
          throw new PluginError('unavailable', 'Clipboard unavailable');
        }
        const text = await navigator.clipboard.readText();
        lifetime.assertActive();
        return text;
      },
    },
    files: {
      async pick(
        options: {
          accept?: string[];
          multiple?: boolean;
          signal?: AbortSignal;
        } = {}
      ) {
        lifetime.assertActive();
        const signal = options.signal
          ? AbortSignal.any([options.signal, lifetime.signal])
          : lifetime.signal;
        signal.throwIfAborted();
        return new Promise<File[]>((resolve, reject) => {
          const input = document.createElement('input');
          input.type = 'file';
          input.hidden = true;
          input.accept = options.accept?.join(',') ?? '';
          input.multiple = options.multiple ?? false;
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
      },
      async save(name: string, data: Blob) {
        lifetime.assertActive();
        const filename = fileName(name);
        if (nativeSave) {
          await nativeSave(data, filename, lifetime.signal);
          lifetime.assertActive();
          return;
        }
        const link = document.createElement('a');
        link.download = filename;
        const url = URL.createObjectURL(data);
        link.href = url;
        const cleanup = lifetime.add(() => {
          clearTimeout(timer);
          URL.revokeObjectURL(url);
        });
        const timer = setTimeout(cleanup.dispose, 10000);
        try {
          link.click();
        } catch (error) {
          cleanup.dispose();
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
          throw error;
        }
        lifetime.assertActive();
        return 'shared' as const;
      },
    },
  };
}
