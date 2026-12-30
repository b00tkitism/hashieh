import { satisfies, valid, validRange } from 'semver';

import { PluginError } from './errors';
import type { Host } from './host';
import { abortable, type Lifetime, Signal } from './lifetime';
import type { Entry } from './plugin';
import {
  authorizeService,
  serviceAccess,
  serviceChanges,
  type ServiceGrant,
  serviceRequirements,
} from './service-access';
import {
  exportedField,
  providerFailure,
  serviceExports,
  serviceResult,
  startFailure,
} from './service-boundary';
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

type Contract = { version: string; requires: ServiceGrant[] };
type Offer = Contract & { run: Method };
type ServiceOptions = { version?: string; requires?: readonly ServiceGrant[] };
const provided = new WeakMap<Lifetime, Map<string, Offer>>();
const reserved = new Set(['__proto__', 'prototype', 'constructor', 'then']);

function methodName(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 150) {
    throw new PluginError(
      'invalid',
      'A method needs a name of 1 to 150 letters'
    );
  }
}

function contractFor(entry: Entry, options: ServiceOptions): Contract {
  const { manifest } = entry;
  const { version = manifest.version, requires = [] } = options;
  const declared = new Set<string>([
    ...manifest.capabilities,
    ...(manifest.optionalCapabilities ?? []),
  ]);
  if (
    typeof version !== 'string' ||
    version.length > 128 ||
    !valid(version) ||
    !Array.isArray(requires) ||
    requires.length > declared.size ||
    requires.some(name => !declared.has(name)) ||
    new Set(requires).size !== requires.length
  ) {
    throw new PluginError(
      'invalid',
      'Supply a semantic version and distinct declared grants'
    );
  }
  return { version, requires: [...requires] };
}

type Channel = { signal: Signal<ServiceValue>; listeners: number };

/** Subscription handles can outlive a provider. Empty channels never do. */
export class PluginEvents {
  private readonly signals = new Map<string, Channel>();
  private readonly volume = new WeakMap<Lifetime, number>();
  private depth = 0;

  emit(entry: Entry, event: string, value: ServiceValue) {
    const { lifetime, manifest } = entry;
    const count = this.volume.get(lifetime) ?? 0;
    if (count >= 1024 || this.depth >= 16) {
      throw new PluginError('limit', 'Too many service events');
    }
    if (!count) setTimeout(() => this.volume.delete(lifetime), 0);
    this.volume.set(lifetime, count + 1);
    ++this.depth;
    try {
      this.signals.get(`${manifest.id} ${event}`)?.signal.emit(value);
    } finally {
      --this.depth;
    }
  }

  subscribe(id: string, event: string, fn: (value: ServiceValue) => void) {
    const key = `${id} ${event}`;
    const channel = this.signals.get(key) ?? {
      signal: new Signal<ServiceValue>(),
      listeners: 0,
    };
    if (channel.listeners >= 256)
      throw new PluginError('limit', 'Too many listeners for this event');
    this.signals.set(key, channel);
    ++channel.listeners;
    const off = channel.signal.subscribe(fn);
    return () => {
      off();
      if (--channel.listeners === 0) this.signals.delete(key);
    };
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
    const result = await abortable(signal, (async () => work(signal))());
    signal.throwIfAborted();
    return result;
  } catch (error) {
    // Stopping a plugin also fails what it was doing. Say why.
    signal.throwIfAborted();
    throw error;
  } finally {
    cleanups.forEach(cleanup => cleanup());
  }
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
    if (typeof id !== 'string' || id.length > 160)
      throw new PluginError('invalid', 'Invalid dependency ID');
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

  function find(owner: Entry, method: string) {
    const offer = provided.get(owner.lifetime)?.get(method);
    if (offer) return { offer, version: offer.version };
    const field = exportedField(owner, method);
    if (typeof field !== 'function') return;
    return { field, version: owner.manifest.version };
  }

  function describe(id: string, method: string) {
    check();
    methodName(method);
    if (status(id).status !== 'available') return;
    const owner = host.entries.get(id);
    if (!owner) return;
    const found = find(owner, method);
    if (!found) return;
    const { requires } = serviceRequirements(owner, found.offer?.requires);
    return { version: found.version, requires };
  }

  async function invoke(
    id: string,
    method: string,
    args: readonly unknown[] = [],
    {
      signal,
      timeoutMs = defaultTimeoutMs,
      contract,
    }: CallOptions & { contract?: string } = {}
  ) {
    check();
    checkTimeout(timeoutMs);
    methodName(method);
    const { status: now, reason } = status(id);
    signal?.throwIfAborted();
    if (!Array.isArray(args)) {
      throw new PluginError('invalid', 'Pass the arguments as a list');
    }
    if (
      contract !== undefined &&
      (typeof contract !== 'string' ||
        !contract.trim() ||
        contract.length > 128 ||
        !validRange(contract))
    ) {
      throw new PluginError('invalid', 'Supply a semantic version range');
    }
    const owner = host.entries.get(id);
    if (now !== 'available' || !owner) {
      throw new PluginError(
        'unavailable',
        `Unavailable dependency: ${id} is ${reason ?? now}`,
        { provider: id }
      );
    }
    const found = find(owner, method);
    if (!found) {
      throw new PluginError('not_found', `Missing service: ${id}.${method}`, {
        provider: id,
      });
    }
    if (contract && !satisfies(found.version, contract)) {
      throw new PluginError('version', 'Incompatible service version', {
        provider: id,
      });
    }
    const { offer, field } = found;
    const api = owner.exports;
    const access = serviceAccess(host, entry, owner, () =>
      provided.get(owner.lifetime)?.get(method)
    );
    const endings = [
      callerStopped(entry),
      providerStopped(owner),
      cancelled(signal),
      cancelled(access.signal),
    ];
    try {
      const input = copyValue(args, callBytes) as ServiceValue[];
      return await until(
        endings,
        async stopped => {
          access.check();
          const abort = new AbortController();
          const stop = () => abort.abort();
          stopped.addEventListener('abort', stop, { once: true });
          let result: unknown;
          try {
            result = await owner.timings.run(`service:${method}`, () =>
              offer
                ? offer.run(input, {
                    id: manifest.id,
                    version: manifest.version,
                    signal: AbortSignal.any([lifetime.signal]),
                    callSignal: abort.signal,
                  })
                : Reflect.apply(field, api, input)
            );
          } catch {
            throw providerFailure(id);
          } finally {
            stopped.removeEventListener('abort', stop);
          }
          stopped.throwIfAborted();
          access.check();
          const detached = serviceResult(owner, method, result);
          access.check();
          return detached;
        },
        { ms: timeoutMs, provider: id }
      );
    } finally {
      access.close();
    }
  }

  let subscriptions = 0;

  return {
    status,
    describe,
    exports(id: string) {
      check();
      if (!Object.hasOwn(manifest.dependencies, id)) {
        throw new PluginError('invalid', `Undeclared dependency ${id}`);
      }
      const owner = host.entries.get(id);
      if (!owner || status(id).status !== 'available') {
        throw new PluginError('unavailable', 'Dependency unavailable', {
          provider: id,
        });
      }
      return serviceExports(host, entry, owner, check, key =>
        provided.get(owner.lifetime)?.get(key)
      );
    },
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
    provide(methods: Methods, options: ServiceOptions = {}) {
      check();
      if (
        !methods ||
        typeof methods !== 'object' ||
        Array.isArray(methods) ||
        !options ||
        typeof options !== 'object' ||
        Array.isArray(options)
      ) {
        throw new PluginError(
          'invalid',
          'Supply service methods and contract options'
        );
      }
      const contract = contractFor(entry, options);
      const all = provided.get(lifetime) ?? new Map<string, Offer>();
      const added = Object.keys(methods).map(name => {
        methodName(name);
        const fn = Object.getOwnPropertyDescriptor(methods, name)?.value;
        if (typeof fn !== 'function' || reserved.has(name)) {
          throw new PluginError('invalid', 'provide() needs named functions');
        }
        if (all.has(name)) {
          throw new PluginError(
            'conflict',
            `This plugin already provides ${name}`
          );
        }
        const run: Method = (args, caller) =>
          Reflect.apply(fn, methods, [args, caller]);
        return { name, run };
      });
      if (!added.length || all.size + added.length > 256) {
        throw new PluginError(
          'limit',
          'Provide between 1 and 256 service methods'
        );
      }
      provided.set(lifetime, all);
      for (const { name, run } of added) {
        all.set(name, { ...contract, run });
      }
      const registration = lifetime.add(() => {
        for (const { name } of added) all.delete(name);
        serviceChanges(entry).emit();
      }, 'service');
      serviceChanges(entry).emit();
      return registration;
    },
    emit(event: string, payload?: unknown) {
      check();
      checkEvent(event);
      host.pluginEvents.emit(entry, event, copyValue(payload, eventBytes));
    },
    on(id: string, event: string, callback: (payload: never) => unknown) {
      check();
      status(id);
      checkEvent(event);
      if (typeof callback !== 'function')
        throw new PluginError('invalid', 'Supply an event listener');
      if (subscriptions >= 256)
        throw new PluginError('limit', 'Too many service subscriptions');
      const notify = lifetime.timed(
        'event:plugins',
        callback as (payload: ServiceValue) => unknown
      );
      const off = host.pluginEvents.subscribe(id, event, payload => {
        // Activation can itself publish an event. Recheck even if an earlier
        // listener revoked access in this same synchronous dispatch.
        const current = status(id);
        const owner = host.entries.get(id);
        if (
          !owner ||
          owner.lifetime.disposed ||
          current.status === 'missing' ||
          current.status === 'incompatible'
        )
          return;
        try {
          authorizeService(host, entry, owner);
        } catch {
          return;
        }
        return notify(copyValue(payload, eventBytes));
      });
      ++subscriptions;
      return lifetime.add(() => {
        off();
        --subscriptions;
      }, 'event:plugins');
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
          authorizeService(host, entry, provider);
          await host.activateFor(entry, provider, id).catch(failure => {
            throw startFailure(id, failure);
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
  if (owner === caller) {
    await until([callerStopped(caller)], () =>
      host.startOwner(id, () =>
        host.activateFor(caller, owner, `Command ${id}`)
      )
    );
    return until([callerStopped(caller)], () =>
      host.runHandler(owner, id, args)
    );
  }
  const provider = owner.manifest.id;
  const input = copyValue(args, callBytes) as unknown[];
  const access = serviceAccess(host, caller, owner);
  const endings = [callerStopped(caller), cancelled(access.signal)];
  try {
    await until(endings, async () => {
      try {
        await host.startOwner(id, () =>
          host.activateFor(caller, owner, `Command ${id}`)
        );
      } catch (failure) {
        throw startFailure(provider, failure);
      }
    });
    endings.push(providerStopped(owner));
    access.check();
    const result = await until(endings, async () => {
      try {
        return await host.runHandler(owner, id, input);
      } catch {
        throw providerFailure(provider);
      }
    });
    access.check();
    let detached: ServiceValue;
    try {
      detached = copyValue(result, callBytes);
    } catch {
      // The command has already taken effect. Do not invite a second try.
      console.debug(
        `[${caller.manifest.id}] gets no result of ${id} from ${provider}.`
      );
      return undefined;
    }
    access.check();
    return detached;
  } finally {
    access.close();
  }
}
