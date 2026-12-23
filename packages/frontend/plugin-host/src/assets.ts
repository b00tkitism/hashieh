import { parse, PluginError } from './errors';
import { path } from './manifest';
import type { Entry } from './plugin';
import { workerCalls } from './worker-calls';

const maxWorkers = 8;

export function pluginAssets(entry: Entry, check: () => void) {
  const { manifest, source, lifetime } = entry;
  const urls = new Map<string, string>();
  const assetUrl = (file: string) => {
    check();
    const key = parse(path, file);
    const blob = source.assets.get(key);
    if (!blob) {
      throw new PluginError('not_found', `Missing offline asset: ${key}`);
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

  return {
    assetUrl,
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
