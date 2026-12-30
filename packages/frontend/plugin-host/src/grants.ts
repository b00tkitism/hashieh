import { PluginError, storageError } from './errors';
import { type Lifetime, Signal } from './lifetime';
import { eraseFolders, eraseRecordDrafts } from './local-database';
import type { Manifest } from './manifest';
import type { Entry, Options } from './plugin';
import { forgetRecordPages } from './record-offline-storage';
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

export type GrantAudit = (
  entry: Entry,
  name: string,
  result: 'granted' | 'refused' | 'revoked' | 'failed' | 'cancelled'
) => void;

type State = 'allowed' | 'ask' | 'undeclared';

// The decisions belong to one approved package. An update asks again if it
// requests more. False is a refusal. Work of the plugin alone can never reopen
// it.
type Allowed = Record<string, boolean>;
type Saved = {
  approval: string;
  allowed: Allowed;
  /** A refused grant cannot revive a previous session after a fast regrant. */
  epochs?: Record<string, string>;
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
    (!requested.includes('notes.scoped') ||
      next.capabilities.includes('notes.scoped')) &&
    requestedAccess(next).every(access => requested.includes(access)));

/** What the user allowed each plugin beyond its installation. */
export class Grants {
  private readonly changed = new Signal<{ entry: Entry; names: string[] }>();
  /** What was last read, to tell plugins what is different. */
  private readonly known = new WeakMap<Entry, Allowed>();
  private readonly running = new WeakMap<
    Lifetime,
    Map<
      string,
      { target: string | URL; controller: AbortController; epoch?: string }
    >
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
    private readonly ask?: Options['askPermission'],
    private readonly audit?: GrantAudit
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

  // A deployment may replace an unrelated manual package with the same ID.
  // Never reuse its consent, folder handles or private draft generations.
  private key(id: string, key: string) {
    return this.entries.get(id)?.source.deployment ? 'deployment:' + key : key;
  }

  private saved(id: string): Saved | undefined {
    try {
      return (
        JSON.parse(
          this.storage.getItem(this.key(id, storageKey(id))) ?? 'null'
        ) ?? undefined
      );
    } catch {
      // Unreadable decisions count as none.
      return;
    }
  }

  private read({ manifest, source }: Entry): Allowed {
    const saved = this.saved(manifest.id);
    if (!saved) return {};
    if (goesOn(saved, manifest, source.approval)) return { ...saved.allowed };
    // A build update has no install dialog. A broader manifest must never
    // restore access the user refused, even for newly required permissions.
    return source.deployment
      ? Object.fromEntries(
          Object.entries(saved.allowed ?? {}).filter(
            ([, value]) => value === false
          )
        )
      : {};
  }

  private allowed(entry: Entry) {
    const allowed = this.read(entry);
    if (!this.known.has(entry)) {
      this.known.set(entry, allowed);
    }
    return allowed;
  }

  /** A website request also depends on the network switch. A quick
   * revoke and re-enable must still cancel older work in other windows. */
  private epoch(entry: Entry, name: string) {
    const epochs = this.saved(entry.manifest.id)?.epochs;
    return entry.source.deployment && name.startsWith(prefix)
      ? JSON.stringify([epochs?.[name], epochs?.net])
      : epochs?.[name];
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
      const running = this.running.get(entry.lifetime);
      for (const [name, { target, controller, epoch }] of running ?? []) {
        if (
          this.epoch(entry, name) !== epoch ||
          this.state(entry, target) !== 'allowed'
        ) {
          running?.delete(name);
          controller.abort(this.refusal(entry, name));
          if (!names.includes(name)) names.push(name);
        }
      }
      if (!names.length) continue;
      any = true;
      this.known.set(entry, now);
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
      // A host previously refused by name can become a declared server.
      return entry.source.deployment && allowed[prefix + url.host] === false
        ? 'ask'
        : net;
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
    // A suspended window can miss both storage events. Compare generations
    // on use as well, before accepting any response or scoped revision.
    const name = typeof target === 'string' ? target : prefix + target.host;
    const running = this.running.get(entry.lifetime);
    const prior = running?.get(name);
    if (
      prior &&
      (state !== 'allowed' || prior.epoch !== this.epoch(entry, name))
    ) {
      running?.delete(name);
      prior.controller.abort(this.refusal(entry, name));
    }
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
      epoch: this.epoch(entry, name),
      controller: new AbortController(),
    };
    running.set(name, work);
    return work.controller.signal;
  }

  /** A device-local generation. Allowing a grant again cannot restore the
   * folder handles selected before a refusal, even in a different window. */
  folderEpoch(id: string, initialize = false) {
    return this.generation(this.key(id, 'folder-epoch:' + id), initialize);
  }

  draftEpoch(id: string, initialize = false) {
    return this.generation(
      this.key(id, 'record-draft-epoch:' + id),
      initialize
    );
  }

  private generation(key: string, initialize: boolean) {
    const saved = this.storage.getItem(key);
    if (saved || !initialize) return saved;
    const value = crypto.randomUUID();
    this.storage.setItem(key, value);
    return value;
  }

  forgetDrafts(id: string) {
    const generation = this.draftEpoch(id);
    this.storage.removeItem(this.key(id, 'record-draft-epoch:' + id));
    if (generation)
      eraseRecordDrafts(id, generation).catch(() => {
        console.warn('Could not clear obsolete record drafts');
      });
  }

  forgetFolders(id: string) {
    const generation = this.folderEpoch(id);
    this.storage.removeItem(this.key(id, 'folder-epoch:' + id));
    if (generation) {
      eraseFolders(id, generation).catch(() => {
        console.warn('Could not clear obsolete directory handles');
      });
    }
  }

  /** The user's decision, for this package only. */
  set(entry: Entry, names: string[], allow: boolean) {
    // The click that refuses, in a question or in Settings, is no wish to be
    // asked again. Plugins hear of the change below and may ask at once.
    this.commandAt = -Infinity;
    const allowed = this.allowed(entry);
    // A site-only approval must never restore a network switch the user
    // turned off. This also covers a stale dialog in another window.
    if (
      allow &&
      entry.source.deployment &&
      allowed.net === false &&
      names.some(name => name.startsWith(prefix)) &&
      !names.includes('net')
    )
      throw this.refusal(entry, 'net');
    // Allowing a server means that the plugin may use the network.
    const net =
      allow &&
      names.some(name => name.startsWith(prefix)) &&
      !this.has(entry, 'net');
    const decisions = net ? ['net', ...names] : names;
    const revoked = new Set(
      allow ? [] : decisions.filter(name => this.has(entry, name))
    );
    for (const name of decisions) {
      allowed[name] = allow;
    }
    const epochs = { ...this.saved(entry.manifest.id)?.epochs };
    if (!allow)
      for (const name of decisions) epochs[name] = crypto.randomUUID();
    const saved: Saved = {
      approval: entry.source.approval,
      allowed,
      ...(Object.keys(epochs).length ? { epochs } : {}),
      requested: requestedAccess(entry.manifest),
    };
    try {
      if (
        !allow &&
        names.some(
          n =>
            n === 'records.read' ||
            n === 'records.write' ||
            n === 'records.drafts'
        )
      )
        this.forgetDrafts(entry.manifest.id);
      if (
        !allow &&
        names.some(n => n === 'records.read' || n === 'records.offline')
      )
        forgetRecordPages(this.storage, entry.manifest.id);
      if (!allow && names.includes('files.directory'))
        this.forgetFolders(entry.manifest.id);
      this.storage.setItem(
        this.key(entry.manifest.id, storageKey(entry.manifest.id)),
        JSON.stringify(saved)
      );
    } catch (error) {
      for (const name of decisions) this.audit?.(entry, name, 'failed');
      throw storageError(error);
    }
    for (const name of decisions) {
      this.audit?.(
        entry,
        name,
        allow ? 'granted' : revoked.has(name) ? 'revoked' : 'refused'
      );
    }
    this.refresh();
  }

  /**
   * What Settings shows: optional capabilities, AI and sensitive access even if required,
   * and every other question that the user answered. A refused one stays,
   * because it can be allowed only there if the plugin has no button for it.
   */
  list(entry: Entry): { permission: Permission; allowed: boolean }[] {
    const { capabilities, optionalCapabilities = [] } = entry.manifest;
    // A deployment has no disable or uninstall action. All declared grants
    // remain individually revocable, including write and network access.
    const revocable = entry.source.deployment
      ? capabilities
      : capabilities.filter(
          name =>
            name !== 'storage' && name !== 'workspace.write' && name !== 'net'
        );
    const allowed = this.allowed(entry);
    const answered = Object.keys(allowed).filter(
      name =>
        (name.startsWith(prefix) &&
          (!entry.source.deployment || allowed.net !== false)) ||
        name === toolNetwork
    );
    return [...revocable, ...optionalCapabilities, ...answered].map(name => ({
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
    this.forgetDrafts(id);
    forgetRecordPages(this.storage, id);
    this.storage.removeItem(this.key(id, storageKey(id)));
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
    if (url && entry.source.deployment && this.allowed(entry).net === false)
      return false;
    // A named server needs only the capability unless the user has
    // separately refused it in this deployment.
    const server =
      url &&
      ((entry.source.deployment &&
        this.allowed(entry)[prefix + url.host] === false) ||
        !(manifest.hosts ?? []).some(
          pattern => pattern !== '*' && coversServer(pattern, url)
        ));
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
    const epoch = this.epoch(entry, permission);
    const stale = () =>
      signal.aborted ||
      (entry.source.deployment && this.epoch(entry, permission) !== epoch);
    const answer = this.questions.then(async () => {
      if (stale() || !this.ask) {
        return false;
      }
      if (this.has(entry, permission)) {
        return true;
      }
      let allow: boolean;
      try {
        allow = await this.ask({ plugin: manifest, permission, signal });
      } catch (error) {
        this.audit?.(
          entry,
          permission,
          signal.aborted ? 'cancelled' : 'failed'
        );
        throw error;
      }
      if (stale()) {
        this.audit?.(entry, permission, 'cancelled');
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
