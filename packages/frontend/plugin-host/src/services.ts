import { satisfies } from 'semver';

import { errorText, PluginError } from './errors';
import type { Host } from './host';
import { abortable, type Lifetime, Signal } from './lifetime';
import type { Entry } from './plugin';
import {
  callBytes,
  copyValue,
  eventBytes,
  type ServiceValue,
} from './service-values';
import { checkTimeout } from './tasks';

type Status = 'missing' | 'incompatible' | 'inactive' | 'available';
type Reason =
  | 'not-started'
  | 'disabled'
  | 'failed'
  | 'blocked'
  | 'pending-reload';
type Provider = { status: Status; version?: string; reason?: Reason };
type CallOptions = { signal?: AbortSignal; timeoutMs?: number };
type Caller = {
  id: string;
  version: string;
  signal: AbortSignal;
  callSignal: AbortSignal;
};
type Method = (args: ServiceValue[], caller: Caller) => unknown;
type Methods = Record<string, Method>;

const defaultTimeoutMs = 60_000;

/** What each running plugin offers besides the object activate() returned. */
const provided = new WeakMap<Lifetime, Map<string, Method>>();

/** Events between plugins. Listeners outlive the plugin that they listen to. */
export class PluginEvents {
  private readonly signals = new Map<string, Signal<ServiceValue>>();

  emit(id: string, event: string, value: ServiceValue) {
    this.signals.get(`${id} ${event}`)?.emit(value);
  }

  subscribe(id: string, event: string, fn: (value: ServiceValue) => void) {
    const key = `${id} ${event}`;
    let signal = this.signals.get(key);
    if (!signal) {
      signal = new Signal();
      this.signals.set(key, signal);
    }
    return signal.subscribe(fn);
  }
}

function reasonOf(host: Host, entry: Entry): Reason {
  const { status, source } = entry;
  switch (status) {
    case 'disabled':
      // The user switched it on, but the host keeps it off.
      if (source.enabled) {
        return host.isSwitchedOff(entry) ? 'failed' : 'blocked';
      }
      return status;
    case 'failed':
    case 'blocked':
      return status;
    case 'pending reload':
      return 'pending-reload';
    default:
      return 'not-started';
  }
}

type Ending = {
  signal?: AbortSignal;
  reason: (signal: AbortSignal) => unknown;
};

const callerStopped = ({ lifetime }: Entry): Ending => ({
  signal: lifetime.signal,
  reason: () => new PluginError('disposed', 'Plugin disposed'),
});
const providerStopped = (provider: Entry): Ending => ({
  signal: provider.lifetime.signal,
  reason: () => {
    const { id } = provider.manifest;
    return new PluginError('closed', `Provider disposed: ${id}`, {
      provider: id,
    });
  },
});
const cancelled = (signal?: AbortSignal): Ending => ({
  signal,
  reason: ({ reason }) => reason,
});

/**
 * Settle with the work, or at once when one of these ends. The work gets a
 * signal that aborts then, and never once it is done.
 */
async function until<T>(
  endings: Ending[],
  work: (signal: AbortSignal) => T | Promise<T>,
  timeout?: { ms: number; provider: string }
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const cleanups = endings.flatMap(({ signal: ending, reason }) => {
    if (!ending) {
      return [];
    }
    const stop = () => controller.abort(reason(ending));
    if (ending.aborted) {
      stop();
    }
    ending.addEventListener('abort', stop, { once: true });
    return [() => ending.removeEventListener('abort', stop)];
  });
  if (timeout) {
    const { ms, provider } = timeout;
    const timer = setTimeout(
      () =>
        controller.abort(
          new PluginError('timeout', `${provider} did not answer in ${ms}ms`, {
            provider,
          })
        ),
      ms
    );
    cleanups.push(() => clearTimeout(timer));
  }
  try {
    signal.throwIfAborted();
    return await abortable(signal, (async () => work(signal))());
  } catch (error) {
    // Stopping a plugin also fails what it was doing. Say why.
    signal.throwIfAborted();
    throw error;
  } finally {
    cleanups.forEach(cleanup => cleanup());
  }
}

/** A prototype of JavaScript or the browser. Works across realms. */
function isBuiltIn(prototype: object) {
  const { constructor } = prototype;
  return (
    Object.hasOwn(prototype, 'constructor') &&
    typeof constructor === 'function' &&
    /\{\s*\[native code\]\s*\}$/.test(
      Function.prototype.toString.call(constructor)
    )
  );
}

/**
 * A method of the object that activate() returned, also if its class or a
 * parent class of the author has it. Those of JavaScript's own classes, such
 * as `toString` or `clear` of a Map, are not services.
 */
function findMethod(api: unknown, name: string) {
  if (!api || typeof api !== 'object') {
    return undefined;
  }
  for (
    let holder: object | null = api;
    holder && (holder === api || !isBuiltIn(holder));
    holder = Object.getPrototypeOf(holder)
  ) {
    if (Object.hasOwn(holder, name)) {
      const method = (api as Record<string, unknown>)[name];
      return name !== 'constructor' && typeof method === 'function'
        ? method
        : undefined;
    }
  }
  return undefined;
}

function checkEvent(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !name || name.length > 150) {
    throw new PluginError(
      'invalid',
      'An event needs a name of 1 to 150 letters'
    );
  }
}

// Optional dependencies never initiate installation, activation or cascading
// teardown. Callers hold a name, not a handle to an obsolete provider.
export function services(host: Host, entry: Entry, check: () => void) {
  const { lifetime, manifest } = entry;
  function status(id: string): Provider {
    lifetime.assertActive();
    const range = Object.hasOwn(manifest.dependencies, id)
      ? manifest.dependencies[id]
      : manifest.optionalDependencies?.[id];
    if (typeof range !== 'string') {
      throw new PluginError(
        'invalid',
        `Undeclared dependency ${id}. Name it in dependencies or optionalDependencies.`
      );
    }
    const provider = host.entries.get(id);
    if (!provider?.source.installed) {
      return { status: 'missing' };
    }
    const { version } = provider.manifest;
    if (!satisfies(version, range)) {
      return { status: 'incompatible', version };
    }
    return provider.status === 'active' && !provider.lifetime.disposed
      ? { status: 'available', version }
      : { status: 'inactive', version, reason: reasonOf(host, provider) };
  }

  async function invoke(
    id: string,
    method: string,
    args: readonly unknown[] = [],
    { signal, timeoutMs = defaultTimeoutMs }: CallOptions = {}
  ) {
    check();
    checkTimeout(timeoutMs);
    const { status: now, reason } = status(id);
    signal?.throwIfAborted();
    if (!Array.isArray(args)) {
      throw new PluginError('invalid', 'Pass the arguments as a list');
    }
    const owner = host.entries.get(id);
    if (now !== 'available' || !owner) {
      throw new PluginError(
        'unavailable',
        `Unavailable dependency: ${id} is ${reason ?? now}`,
        { provider: id }
      );
    }
    const api = owner.exports;
    const offered = provided.get(owner.lifetime)?.get(method);
    const own = offered ? undefined : findMethod(api, method);
    if (!offered && !own) {
      throw new PluginError('not_found', `Missing service: ${id}.${method}`, {
        provider: id,
      });
    }
    const input = copyValue(args, callBytes) as ServiceValue[];
    // An AI tool of this plugin can start meanwhile. The provider has acted by
    // then, so its answer still counts.
    const result = await until(
      [callerStopped(entry), providerStopped(owner), cancelled(signal)],
      callSignal =>
        owner.timings.run(`service:${method.slice(0, 150)}`, () =>
          offered
            ? offered(input, {
                id: manifest.id,
                version: manifest.version,
                signal: lifetime.signal,
                callSignal,
              })
            : Reflect.apply(own as () => unknown, api, input)
        ),
      { ms: timeoutMs, provider: id }
    );
    try {
      return copyValue(result, callBytes);
    } catch (cause) {
      const { code, message } = cause as PluginError;
      const error = new PluginError(
        code,
        `${id}.${method} returned an unusable value. ${message}`,
        { provider: id, cause }
      );
      // A mistake in the provider, whose author has to hear of it.
      owner.lifetime.report(`service:${method.slice(0, 150)}`, error);
      throw error;
    }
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
            previous.reason !== next.reason ||
            previous.version !== next.version
          ) {
            previous = next;
            return notify({ ...next });
          }
        }),
        'event:plugins'
      );
    },
    invoke,
    call: (id: string, method: string, ...args: unknown[]) =>
      invoke(id, method, args),
    provide(methods: Methods) {
      check();
      const added = Object.entries(methods);
      if (added.some(([, fn]) => typeof fn !== 'function')) {
        throw new PluginError('invalid', 'provide() needs functions');
      }
      const all = provided.get(lifetime) ?? new Map<string, Method>();
      const taken = added.find(([name]) => all.has(name));
      if (taken) {
        throw new PluginError(
          'conflict',
          `This plugin already provides ${taken[0]}`
        );
      }
      provided.set(lifetime, all);
      for (const [name, fn] of added) {
        all.set(name, (args, caller) =>
          Reflect.apply(fn, methods, [args, caller])
        );
      }
      return lifetime.add(
        () => added.forEach(([name]) => all.delete(name)),
        'service'
      );
    },
    emit(event: string, payload?: unknown) {
      check();
      checkEvent(event);
      host.pluginEvents.emit(
        manifest.id,
        event,
        copyValue(payload, eventBytes)
      );
    },
    on(id: string, event: string, callback: (payload: never) => unknown) {
      status(id);
      checkEvent(event);
      const notify = lifetime.timed(
        'event:plugins',
        callback as (payload: ServiceValue) => unknown
      );
      return lifetime.add(
        host.pluginEvents.subscribe(id, event, payload => {
          // Another version can mean something else with the same event.
          if (status(id).status === 'incompatible') {
            return undefined;
          }
          return notify(copyValue(payload, eventBytes));
        }),
        'event:plugins'
      );
    },
    async activate(id: string, { signal, timeoutMs }: CallOptions = {}) {
      check();
      checkTimeout(timeoutMs);
      /** The provider, if it still has to start. */
      const waiting = () => {
        const { status: now, reason } = status(id);
        const provider = host.entries.get(id);
        if (now === 'available') {
          return undefined;
        }
        if (!provider || reason !== 'not-started') {
          throw new PluginError(
            'unavailable',
            `Cannot start ${id}: it is ${reason ?? now}`,
            { provider: id }
          );
        }
        return provider;
      };
      const start = async (stopped: AbortSignal) => {
        const enabled = waiting();
        const loading = enabled && host.loading.get(enabled);
        if (loading) {
          // The user has just switched it on. What became of it shows below.
          await until([providerStopped(enabled)], () => loading).catch(
            () => {}
          );
        }
        // Do not start it for a caller that has given up meanwhile.
        stopped.throwIfAborted();
        const provider = waiting();
        if (provider) {
          await host.activateFor(entry, provider, id).catch(cause => {
            throw new PluginError(
              'unavailable',
              `${id} could not start: ${errorText(cause)}`,
              { provider: id, cause }
            );
          });
        }
      };
      status(id);
      signal?.throwIfAborted();
      await until(
        [callerStopped(entry), cancelled(signal)],
        start,
        timeoutMs === undefined ? undefined : { ms: timeoutMs, provider: id }
      );
      return status(id);
    },
  };
}

/** Run a command for a plugin. Other plugins get copies, as services do. */
export async function executeFor(
  host: Host,
  caller: Entry,
  id: string,
  args: unknown[]
): Promise<unknown> {
  const owner = host.commandOwner(id);
  if (!owner) {
    // What the app returns are its own live objects.
    await until([callerStopped(caller)], () => host.executeNative(id, args));
    return undefined;
  }
  const own = owner === caller;
  const input = own ? args : (copyValue(args, callBytes) as unknown[]);
  // If the owner cannot start, the caller gets the reason for that.
  await until([callerStopped(caller)], () =>
    host.startOwner(id, () => host.activateFor(caller, owner, `Command ${id}`))
  );
  const endings = [callerStopped(caller)];
  if (!own) {
    endings.push(providerStopped(owner));
  }
  const result = await until(endings, () => host.runHandler(owner, id, input));
  if (own) {
    return result;
  }
  try {
    return copyValue(result, callBytes);
  } catch (error) {
    // Many handlers return what the last call in them did, such as a panel. The
    // command has worked, and a failure would invite a second try.
    console.debug(
      `[${caller.manifest.id}] gets no result of ${id} from ${owner.manifest.id}. ${errorText(error)}`
    );
    return undefined;
  }
}
