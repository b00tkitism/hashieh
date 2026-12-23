import { parse, PluginError } from './errors';
import { abortable } from './lifetime';
import { path } from './manifest';
import type { Entry } from './plugin';
import { workerCalls } from './worker-calls';

const maxWorkers = 8;

export function pluginAssets(entry: Entry, check: () => void) {
  const { manifest, source, lifetime } = entry;
  const urls = new Map<string, string>();
  const lazy = new Set(manifest.lazyAssets);
  const assetUrl = (file: string) => {
    check();
    const key = parse(path, file);
    const blob = source.assets.get(key);
    if (!blob) {
      throw lazy.has(key)
        ? new PluginError(
            'not_downloaded',
            `${key} is in lazyAssets. Read it with ctx.readAsset.`
          )
        : new PluginError('not_found', `Missing offline asset: ${key}`);
    }
    let url = urls.get(key);
    if (!url) {
      const raw = URL.createObjectURL(blob);
      url = raw + '#' + key;
      lifetime.add(() => {
        URL.revokeObjectURL(raw);
        urls.delete(key);
      }, 'host:asset');
      urls.set(key, url);
    }
    return url;
  };

  const readAsset = async (
    file: string,
    { signal }: { signal?: AbortSignal } = {}
  ) => {
    check();
    const key = parse(path, file);
    const stop = signal
      ? AbortSignal.any([signal, lifetime.signal])
      : lifetime.signal;
    stop.throwIfAborted();
    const held = source.assets.get(key);
    if (held) {
      return held;
    }
    if (!lazy.has(key) || !source.readAsset) {
      throw new PluginError('not_found', `Missing offline asset: ${key}`);
    }
    try {
      // Reads of one file share a download, which only the plugin's end stops.
      return await abortable(stop, source.readAsset(key, lifetime.signal));
    } finally {
      // A stopped plugin hears that, whatever became of the read.
      check();
    }
  };

  return {
    assetUrl,
    readAsset,
    createWorker: (file: string) => {
      check();
      const url = assetUrl(file);
      if ((lifetime.resources().worker ?? 0) >= maxWorkers) {
        throw new PluginError(
          'limit',
          `A plugin can have ${maxWorkers} workers. Terminate one first.`
        );
      }
      const worker = new Worker(url, {
        type: 'module',
        name: `${manifest.id}/${file}`,
      });
      const { call, close } = workerCalls(worker);
      const terminate = worker.terminate.bind(worker);
      const { dispose } = lifetime.add(() => {
        terminate();
        close(
          lifetime.disposed
            ? lifetime.signal.reason
            : new PluginError('closed', 'Worker terminated')
        );
      }, 'worker');
      return Object.assign(worker, { terminate: dispose, dispose, call });
    },
  };
}
