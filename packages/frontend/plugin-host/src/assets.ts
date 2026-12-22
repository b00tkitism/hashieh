import { parse, PluginError } from './errors';
import { path } from './manifest';
import type { Entry } from './plugin';

export function pluginAssets(entry: Entry, check: () => void) {
  const { source, lifetime } = entry;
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
      });
      urls.set(key, url);
    }
    return url;
  };

  return {
    assetUrl,
    createWorker: (file: string) => {
      check();
      const url = assetUrl(file);
      const worker = new Worker(url, { type: 'module' });
      lifetime.add(() => worker.terminate());
      return worker;
    },
  };
}
