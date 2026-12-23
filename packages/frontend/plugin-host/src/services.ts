import { satisfies } from 'semver';

import { PluginError } from './errors';
import type { Host } from './host';
import { copy, type Json } from './json';
import type { Entry } from './plugin';

type Status = 'missing' | 'incompatible' | 'inactive' | 'available';
type Provider = { status: Status; version?: string };

// Optional dependencies never initiate installation, activation or cascading
// teardown. Callers hold a name, not a handle to an obsolete provider.
export function services(host: Host, entry: Entry, check: () => void) {
  const { lifetime, manifest } = entry;
  function status(id: string): Provider {
    lifetime.assertActive();
    const range =
      manifest.dependencies[id] ?? manifest.optionalDependencies?.[id];
    if (typeof range !== 'string') {
      throw new PluginError('invalid', `Undeclared dependency ${id}`);
    }
    const provider = host.entries.get(id);
    if (!provider?.source.installed) {
      return { status: 'missing' };
    }
    const { version } = provider.manifest;
    if (!satisfies(version, range)) {
      return { status: 'incompatible', version };
    }
    const available =
      provider.status === 'active' && !provider.lifetime.disposed;
    return { status: available ? 'available' : 'inactive', version };
  }
  return {
    status,
    onDidChange(id: string, callback: (provider: Provider) => void) {
      const notify = lifetime.timed('event:plugins', callback);
      let previous = status(id);
      return lifetime.add(
        host.updates.subscribe(() => {
          const next = status(id);
          if (
            previous.status !== next.status ||
            previous.version !== next.version
          ) {
            previous = next;
            return notify({ ...next });
          }
        }),
        'event:plugins'
      );
    },
    async call(id: string, method: string, ...args: Json[]) {
      check();
      const owner = host.entries.get(id);
      if (status(id).status !== 'available' || !owner) {
        throw new PluginError('unavailable', `Unavailable dependency: ${id}`);
      }
      const current = owner.lifetime;
      const api = owner.exports as Record<string, unknown> | undefined;
      const fn = api && Object.hasOwn(api, method) && api[method];
      if (typeof fn !== 'function') {
        throw new PluginError('not_found', `Missing service: ${id}.${method}`);
      }
      const result = await owner.timings.run(
        `service:${method.slice(0, 150)}`,
        () => Reflect.apply(fn, api, copy(args))
      );
      check();
      lifetime.assertActive();
      current.assertActive();
      return copy(result);
    },
  };
}
