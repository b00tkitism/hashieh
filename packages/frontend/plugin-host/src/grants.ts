import { PluginError, storageError } from './errors';
import { type Lifetime, Signal } from './lifetime';
import type { Manifest } from './manifest';
import type { Entry, Options } from './plugin';
import { requestedAccess } from './requested-access';

type Capability = Manifest['capabilities'][number];

/** Whether chat can make the plugin's tools contact servers. */
export const toolNetwork = 'ai.tools.network';

/** A capability, or one server that the manifest does not name. */
export type Permission = Capability | typeof toolNetwork | `net:${string}`;

export type PermissionRequest = {
  plugin: Manifest;
  permission: Permission;
  /** Aborts when the plugin stops, which counts as no answer. */
  signal: AbortSignal;
};

type State = 'allowed' | 'ask' | 'undeclared';

// The decisions belong to one approved package. An update asks again if it
// requests more. False is a refusal. Work of the plugin alone can never reopen
// it.
type Allowed = Record<string, boolean>;
type Saved = {
  approval: string;
  allowed: Allowed;
  /** All that the package requested. Records of older hosts lack it. */
  requested?: string[];
};

const prefix = 'net:';
const storageKey = (id: string) => `grants:${id}`;

const isSecure = ({ protocol }: URL) =>
  protocol === 'https:' || protocol === 'wss:';

/**
 * Compares a server with an entry of `hosts` in a manifest. Without a port, an
 * entry means the usual one of the scheme.
 */
export function coversServer(pattern: string, url: URL) {
  const [name, port] = pattern.split(':');
  if (port ? port !== (url.port || (isSecure(url) ? '443' : '80')) : url.port) {
    return false;
  }
  return name.startsWith('*.')
    ? url.hostname.endsWith(name.slice(1))
    : name === url.hostname;
}

/** A manifest without `hosts` says nothing, so the user decides each time. */
export const asksForServers = ({ hosts }: Pick<Manifest, 'hosts'>) =>
  !hosts || hosts.includes('*');

/** Reads `net:notes.example.org:8443`. Anything but a server is undefined. */
function parseServer(permission: string) {
  try {
    const url = new URL(`https://${permission.slice(prefix.length)}`);
    return url.href === `https://${url.host}/` ? url : undefined;
  } catch {
    return undefined;
  }
}

// As long as Chromium lets a page act on a click.
const commandMs = 5000;

/**
 * Whether the user clicked or ran something with a key. The browser's own
 * `userActivation` also counts each letter that is typed into a note.
 */
function isCommand(event: Event) {
  if (!event.isTrusted || event.type === 'click') {
    return event.isTrusted;
  }
  const { key, repeat, ctrlKey, metaKey, altKey } = event as KeyboardEvent;
  return (
    !repeat && (ctrlKey || metaKey || altKey || /^(Enter|F\d+)$/.test(key))
  );
}

/** Decisions go on for an update that asks for nothing more. */
const goesOn = (
  { approval, requested }: Saved,
  next: Manifest,
  nextApproval?: string
) =>
  approval === nextApproval ||
  (!!requested &&
    requestedAccess(next).every(access => requested.includes(access)));

/** What the user allowed each plugin beyond its installation. */
export class Grants {
  private readonly changed = new Signal<{ entry: Entry; names: string[] }>();
  /** What was last read, to tell plugins what is different. */
  private readonly known = new WeakMap<Entry, Allowed>();
  private readonly running = new WeakMap<
    Lifetime,
    Map<string, { target: string | URL; controller: AbortController }>
  >();
  private readonly pending = new WeakMap<
    Lifetime,
    Map<string, Promise<boolean>>
  >();
  /** One question at a time, whichever plugin asks. */
  private questions: Promise<unknown> = Promise.resolve();
  /** When the user last clicked, unless that click made a decision. */
  private commandAt = -Infinity;

  /** Origins of the AFFiNE servers this client uses. */
  appOrigins: () => string[] = () => [];

  constructor(
    private readonly storage: Options['storage'],
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly updated: () => void,
    private readonly ask?: Options['askPermission']
  ) {
    if (typeof window !== 'undefined') {
      // Another tab of this account can take a permission away.
      window.addEventListener('storage', ({ key }) => {
        if (key === null || key.includes(storageKey(''))) {
          this.refresh();
        }
      });
      const note = (event: Event) => {
        if (isCommand(event)) {
          this.commandAt = performance.now();
        }
      };
      window.addEventListener('click', note, true);
      window.addEventListener('keydown', note, true);
    }
  }

  private saved(id: string): Saved | undefined {
    try {
      return (
        JSON.parse(this.storage.getItem(storageKey(id)) ?? 'null') ?? undefined
      );
    } catch {
      // Unreadable decisions count as none.
      return;
    }
  }

  private read({ manifest, source }: Entry): Allowed {
    const saved = this.saved(manifest.id);
    return saved && goesOn(saved, manifest, source.approval)
      ? { ...saved.allowed }
      : {};
  }

  private allowed(entry: Entry) {
    const allowed = this.read(entry);
    if (!this.known.has(entry)) {
      this.known.set(entry, allowed);
    }
    return allowed;
  }

  private refresh() {
    let any = false;
    for (const entry of this.entries.values()) {
      const before = this.known.get(entry);
      const now = this.read(entry);
      if (!before) {
        continue;
      }
      const names = Object.keys({ ...before, ...now }).filter(
        name => before[name] !== now[name]
      );
      if (!names.length) {
        continue;
      }
      any = true;
      this.known.set(entry, now);
      const running = this.running.get(entry.lifetime);
      for (const [name, { target, controller }] of running ?? []) {
        if (this.state(entry, target) !== 'allowed') {
          running?.delete(name);
          controller.abort(this.refusal(entry, name));
        }
      }
      this.changed.emit({ entry, names });
    }
    if (any) {
      this.updated();
    }
  }

  private state(entry: Entry, target: string | URL): State {
    const { manifest } = entry;
    const { capabilities, optionalCapabilities = [], hosts = [] } = manifest;
    const allowed = this.allowed(entry);
    const capability = (name: string): State => {
      const required = capabilities.some(value => value === name);
      if (!required && !optionalCapabilities.some(value => value === name)) {
        return 'undeclared';
      }
      return (allowed[name] ?? required) ? 'allowed' : 'ask';
    };
    if (target === toolNetwork) {
      return [capability('net'), capability('ai.tools')].includes('undeclared')
        ? 'undeclared'
        : allowed[target]
          ? 'allowed'
          : 'ask';
    }
    if (typeof target === 'string' && !target.startsWith(prefix)) {
      return capability(target);
    }
    const url = typeof target === 'string' ? parseServer(target) : target;
    const net = capability('net');
    if (!url || net === 'undeclared') {
      return 'undeclared';
    }
    if (hosts.some(pattern => pattern !== '*' && coversServer(pattern, url))) {
      return net;
    }
    if (this.isApp(url) || !asksForServers(manifest)) {
      return 'undeclared';
    }
    return net === 'allowed' && allowed[prefix + url.host] ? 'allowed' : 'ask';
  }

  /** Whether an address belongs to AFFiNE, by default on the same port. */
  isApp(url: URL, anyPort = false) {
    return this.appOrigins().some(origin => {
      if (!URL.canParse(origin)) {
        return false;
      }
      const app = new URL(origin);
      return anyPort ? app.hostname === url.hostname : app.host === url.host;
    });
  }

  has(entry: Entry, target: string | URL) {
    return this.state(entry, target) === 'allowed';
  }

  /** Throws unless the plugin may use this now. */
  check(entry: Entry, target: string | URL) {
    const state = this.state(entry, target);
    if (state === 'undeclared') {
      throw this.undeclared(entry, target);
    }
    if (state === 'ask') {
      throw this.refusal(
        entry,
        typeof target === 'string' ? target : prefix + target.host
      );
    }
  }

  private undeclared({ manifest }: Entry, target: string | URL) {
    const { capabilities, optionalCapabilities = [] } = manifest;
    const net = [...capabilities, ...optionalCapabilities].includes('net');
    if (typeof target === 'string' && (!net || !target.startsWith(prefix))) {
      return new PluginError(
        'missing_capability',
        `Missing capability: ${target}`
      );
    }
    const url = typeof target === 'string' ? parseServer(target) : target;
    if (!url) {
      return new PluginError('invalid', 'Expected a server such as net:host');
    }
    if (!net) {
      return new PluginError('missing_capability', 'Missing capability: net');
    }
    return new PluginError(
      'missing_capability',
      this.isApp(url)
        ? `${url.host} is an AFFiNE server. "hosts" must name it`
        : `"hosts" does not include ${url.host}`
    );
  }

  private refusal({ manifest }: Entry, name: string) {
    return new PluginError(
      'permission_denied',
      name.startsWith(prefix)
        ? `${manifest.name} may not connect to ${name.slice(prefix.length)}`
        : `${manifest.name} may not use ${name}`
    );
  }

  /** A signal for work that must end if the user takes the permission away. */
  signal(entry: Entry, target: string | URL): AbortSignal {
    this.check(entry, target);
    const name = typeof target === 'string' ? target : prefix + target.host;
    const running = this.running.get(entry.lifetime) ?? new Map();
    this.running.set(entry.lifetime, running);
    const work = running.get(name) ?? {
      target,
      controller: new AbortController(),
    };
    running.set(name, work);
    return work.controller.signal;
  }

  /** The user's decision, for this package only. */
  set(entry: Entry, names: string[], allow: boolean) {
    // The click that refuses, in a question or in Settings, is no wish to be
    // asked again. Plugins hear of the change below and may ask at once.
    this.commandAt = -Infinity;
    const allowed = this.allowed(entry);
    // Allowing a server means that the plugin may use the network.
    const net =
      allow &&
      names.some(name => name.startsWith(prefix)) &&
      !this.has(entry, 'net');
    for (const name of net ? ['net', ...names] : names) {
      allowed[name] = allow;
    }
    const saved: Saved = {
      approval: entry.source.approval,
      allowed,
      requested: requestedAccess(entry.manifest),
    };
    try {
      this.storage.setItem(
        storageKey(entry.manifest.id),
        JSON.stringify(saved)
      );
    } catch (error) {
      throw storageError(error);
    }
    this.refresh();
  }

  /**
   * What Settings shows: optional capabilities, access to AI even if required,
   * and every other question that the user answered. A refused one stays,
   * because it can be allowed only there if the plugin has no button for it.
   */
  list(entry: Entry): { permission: Permission; allowed: boolean }[] {
    const { capabilities, optionalCapabilities = [] } = entry.manifest;
    const ai = capabilities.filter(name => name.startsWith('ai.'));
    const answered = Object.keys(this.allowed(entry)).filter(
      name => name.startsWith(prefix) || name === toolNetwork
    );
    return [...ai, ...optionalCapabilities, ...answered].map(name => ({
      permission: name as Permission,
      allowed: this.has(entry, name),
    }));
  }

  /** Whether what the user allowed is off in this version. */
  isResetBy(next: Manifest, approval?: string) {
    const saved = this.saved(next.id);
    return (
      !!saved &&
      Object.values(saved.allowed).includes(true) &&
      !goesOn(saved, next, approval)
    );
  }

  /** Forget a removed plugin. */
  clear(id: string) {
    this.storage.removeItem(storageKey(id));
  }

  /**
   * Asks the user, unless the answer is known. A no stays, so that a plugin
   * which tries again cannot insist. Pass `reopen` if the user wants to be
   * asked once more.
   */
  async request(
    entry: Entry,
    target: string | URL,
    reopen = false
  ): Promise<boolean> {
    const { lifetime, manifest } = entry;
    const state = this.state(entry, target);
    if (state === 'undeclared') {
      throw this.undeclared(entry, target);
    }
    if (state === 'allowed') {
      return true;
    }
    const url =
      typeof target === 'string'
        ? target.startsWith(prefix)
          ? parseServer(target)
          : undefined
        : target;
    // A server that the manifest names needs only the capability.
    const server =
      url &&
      !(manifest.hosts ?? []).some(
        pattern => pattern !== '*' && coversServer(pattern, url)
      );
    const name = server ? prefix + url.host : url ? 'net' : String(target);
    if (this.allowed(entry)[name] === false && !reopen) {
      return false;
    }
    const pending = this.pending.get(lifetime) ?? new Map();
    this.pending.set(lifetime, pending);
    const answer =
      pending.get(name) ??
      this.question(entry, name as Permission).finally(() =>
        pending.delete(name)
      );
    pending.set(name, answer);
    return answer;
  }

  private question(entry: Entry, permission: Permission) {
    const { lifetime, manifest } = entry;
    const { signal } = lifetime;
    const answer = this.questions.then(async () => {
      if (signal.aborted || !this.ask) {
        return false;
      }
      if (this.has(entry, permission)) {
        return true;
      }
      const allow = await this.ask({ plugin: manifest, permission, signal });
      if (signal.aborted) {
        return false;
      }
      this.set(entry, [permission], allow);
      return allow;
    });
    this.questions = answer.catch(() => undefined);
    return answer;
  }

  /** Calls back after what this plugin may do has changed. */
  watch(entry: Entry, changed: () => void) {
    // Later changes are compared with what is allowed now.
    this.allowed(entry);
    return this.changed.subscribe(change => {
      if (change.entry === entry) {
        changed();
      }
    });
  }

  context(entry: Entry, check: () => void) {
    const { lifetime } = entry;
    return {
      has: (permission: Permission) => {
        lifetime.assertActive();
        return this.has(entry, permission);
      },
      request: async (permission: Permission) => {
        check();
        // Outside a browser, as in the test kit, nobody can click.
        const reopen =
          typeof window === 'undefined' ||
          performance.now() - this.commandAt < commandMs;
        return this.request(entry, permission, reopen);
      },
      onDidChange: (fn: (permissions: Permission[]) => void) => {
        lifetime.assertActive();
        // Later changes are compared with what is allowed now.
        this.allowed(entry);
        const notify = lifetime.timed('event:permissions', fn);
        return lifetime.add(
          this.changed.subscribe(change => {
            if (change.entry === entry && !lifetime.disposed) {
              return notify(change.names as Permission[]);
            }
          }),
          'event:permissions'
        );
      },
    };
  }
}
