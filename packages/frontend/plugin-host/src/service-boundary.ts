import { ActivationCycle, PluginError } from './errors';
import type { Host } from './host';
import { abortable, invoke } from './lifetime';
import type { Entry } from './plugin';
import {
  authorizeService,
  serviceAccess,
  type ServiceContract,
} from './service-access';
import {
  callBytes,
  copyValue,
  eventBytes,
  type ServiceValue,
} from './service-values';

export function providerFailure(id: string) {
  return new PluginError(
    'provider_failed',
    'The provider could not complete the request',
    {
      provider: id,
    }
  );
}

export function startFailure(id: string, error: unknown) {
  // Do not forward the original message, cause, stack or any provider objects.
  let cycle = false;
  try {
    cycle = error instanceof ActivationCycle;
  } catch {
    // A thrown value need not even have a readable prototype.
  }
  return new PluginError(
    'unavailable',
    cycle
      ? 'Service unavailable until activation finishes'
      : 'Provider could not start',
    { provider: id }
  );
}

export function serviceResult(owner: Entry, name: string, value: unknown) {
  const { id } = owner.manifest;
  try {
    return copyValue(value, callBytes);
  } catch (failure) {
    const code =
      failure instanceof PluginError && failure.code === 'limit'
        ? 'limit'
        : 'invalid';
    const error = new PluginError(
      code,
      'The provider returned an unusable value',
      {
        provider: id,
      }
    );
    owner.lifetime.report(`service:${name}`, error);
    throw error;
  }
}

/** No property accessors or inherited methods of the platform. Bound the
 * walk for in-page proxies that do not return a real prototype chain. */
export function exportedField(owner: Entry, name: string) {
  if (['constructor', '__proto__', 'prototype', 'then'].includes(name)) return;
  const api = owner.exports;
  if (!api || typeof api !== 'object') return;
  try {
    let holder: object | null = api;
    for (let depth = 0; holder && depth < 32; ++depth) {
      if (holder !== api) {
        const ctor = Object.getOwnPropertyDescriptor(
          holder,
          'constructor'
        )?.value;
        if (
          typeof ctor === 'function' &&
          /\{\s*\[native code\]\s*\}$/.test(
            Function.prototype.toString.call(ctor)
          )
        )
          return;
      }
      const field = Object.getOwnPropertyDescriptor(holder, name);
      if (field) return field.value as unknown;
      holder = Object.getPrototypeOf(holder);
    }
  } catch {
    throw providerFailure(owner.manifest.id);
  }
  return;
}

type Lease = ReturnType<typeof serviceAccess>;

/** A callback is only supported for synchronous onDid…(listener) exports.
 * Only detached values go to the observer and it cannot return a live value. */
function subscribe(
  entry: Entry,
  owner: Entry,
  lease: Lease,
  register: (notify: (...values: unknown[]) => void) => unknown,
  callback: (...args: ServiceValue[]) => unknown
) {
  const ends = [lease.signal, entry.lifetime.signal, owner.lifetime.signal];
  const call = entry.lifetime.timed('event:plugins', callback);
  let live = true;
  let release: (() => void) | undefined;
  const stop = () => sub.dispose();
  const sub = entry.lifetime.add(() => {
    live = false;
    for (const end of ends) end.removeEventListener('abort', stop);
    lease.close();
    release?.();
  }, 'event:plugins');
  for (const end of ends) end.addEventListener('abort', stop, { once: true });
  try {
    const registered = register((...values) => {
      if (!live) return;
      try {
        lease.check();
        const args = copyValue(values, eventBytes) as ServiceValue[];
        lease.check();
        if (live) invoke(() => call(...args), 'Service listener failed');
      } catch {
        stop();
      }
    });
    const dispose =
      registered && typeof registered === 'object'
        ? exportedDispose(registered)
        : undefined;
    if (!dispose) throw providerFailure(owner.manifest.id);
    release = () => {
      try {
        Reflect.apply(dispose, registered, []);
      } catch {
        owner.lifetime.report(
          'service:dispose',
          providerFailure(owner.manifest.id)
        );
      }
    };
    if (!live) release();
    lease.check();
    return sub;
  } catch {
    stop();
    lease.signal.throwIfAborted();
    throw providerFailure(owner.manifest.id);
  }
}

function exportedDispose(value: object) {
  const dispose = (value as { dispose?: unknown }).dispose;
  return typeof dispose === 'function' ? dispose : undefined;
}

/** Preserve synchronous dependency calls without exporting any live objects. */
export function serviceExports(
  host: Host,
  entry: Entry,
  owner: Entry,
  interactive: () => void,
  contract: (name: string) => ServiceContract | undefined
) {
  const { id } = owner.manifest;
  const caller = entry.lifetime;
  const provider = owner.lifetime;
  const api = owner.exports;
  const current = (method?: string) => {
    if (caller.disposed || entry.lifetime !== caller)
      throw new PluginError('disposed', 'Plugin disposed');
    if (
      provider.disposed ||
      owner.lifetime !== provider ||
      owner.exports !== api ||
      host.entries.get(id) !== owner ||
      owner.status !== 'active'
    ) {
      throw new PluginError('closed', 'Provider stopped', { provider: id });
    }
    authorizeService(
      host,
      entry,
      owner,
      method ? contract(method)?.requires : undefined
    );
  };
  const active = () => {
    interactive();
    current();
  };
  active();
  if (!api || typeof api !== 'object')
    return serviceResult(owner, 'exports', api);
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, key) {
      active();
      if (typeof key !== 'string' || !key || key.length > 150) return undefined;
      const field = exportedField(owner, key);
      if (typeof field !== 'function') {
        const detached = serviceResult(owner, key, field);
        current(key);
        return detached;
      }
      return (...args: unknown[]) => {
        active();
        if (
          /^onDid[A-Z]/.test(key) &&
          args.length === 1 &&
          typeof args[0] === 'function'
        ) {
          return subscribe(
            entry,
            owner,
            serviceAccess(host, entry, owner, () => contract(key)),
            listener => Reflect.apply(field, api, [listener]),
            args[0] as (...args: ServiceValue[]) => unknown
          );
        }
        const input = copyValue(args, callBytes) as ServiceValue[];
        active();
        const lease = serviceAccess(host, entry, owner, () => contract(key));
        let value: unknown;
        let pending: boolean;
        try {
          value = Reflect.apply(field, api, input);
          pending = value instanceof Promise;
        } catch {
          lease.close();
          throw providerFailure(id);
        }
        const finish = (result: unknown) => {
          current(key);
          lease.check();
          const detached = serviceResult(owner, key, result);
          current(key);
          lease.check();
          return detached;
        };
        if (pending) {
          const until = AbortSignal.any([
            lease.signal,
            caller.signal,
            provider.signal,
            AbortSignal.timeout(60_000),
          ]);
          return abortable(until, value as Promise<unknown>)
            .then(finish, () => {
              lease.signal.throwIfAborted();
              if (caller.disposed)
                throw new PluginError('disposed', 'Plugin disposed');
              if (provider.disposed)
                throw new PluginError('closed', 'Provider stopped', {
                  provider: id,
                });
              if (until.aborted)
                throw new PluginError('timeout', 'Service timed out', {
                  provider: id,
                });
              throw providerFailure(id);
            })
            .finally(lease.close);
        }
        try {
          return finish(value);
        } finally {
          lease.close();
        }
      };
    },
  });
}
