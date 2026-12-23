import type { Desktop } from '../types/preload';
import {
  cachedSource,
  discover,
  listedSources,
  pruneFiles,
  type SavedReferences,
} from './catalog';
import {
  catalogTransition,
  whenFilesUnused,
  whileUsingFiles,
} from './catalog-lock';
import { errorText, PluginError } from './errors';
import { identifier, type Manifest, type Platform } from './manifest';
import type { Source, StorageWatcher } from './plugin';
import { sdkVersion } from './sdk-version';
import {
  assertSession,
  readSession,
  sessionAccount,
  unreachableReasons,
} from './session';

export const trustedServerKey = 'affine:trusted-plugin-server';

// Followed by a plugin's base URL. The value is the revision that an account
// began to download after the last removal and has not approved yet.
const unfinishedKey = 'affine:unfinished-plugin:';

// The server root defaults to /plugins/. A directory or an index URL can
// select a catalog mounted under any HTTPS path.
export function catalogRoot(value: string) {
  if (!/^https:\/\/[^/\\\s]/i.test(value) || /[\\?#\s]/.test(value)) {
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.username || url.password) {
    return;
  }
  if (url.pathname === '/') {
    return new URL('/plugins/', url).href;
  }
  if (url.pathname.endsWith('/index.json')) {
    return new URL('.', url).href;
  }
  return url.href.endsWith('/') ? url.href : url.href + '/';
}

// Accounts share this device's saved files. Read every account's choices so
// one account's cleanup cannot delete what another still needs.
function savedReferences(): SavedReferences {
  const roots = new Set<string>();
  const approvals = new Set<string>();
  const removed = new Set<string>();
  const unfinished = new Set<string>();
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index) ?? '';
    const value = localStorage.getItem(key) ?? '';
    if (key === trustedServerKey || key.endsWith(`:${trustedServerKey}`)) {
      const root = catalogRoot(value);
      if (root) {
        roots.add(root);
      }
    } else if (key.startsWith(unfinishedKey)) {
      unfinished.add(value);
    } else if (/^extensions:.+:(enabled|rollback|pin):[^:]+$/.test(key)) {
      for (const [approval] of value.matchAll(/sha256:[a-f\d]{64}/g)) {
        approvals.add(approval);
      }
      // This decision stays until the account installs the plugin again.
      if (value.startsWith('removed:')) {
        removed.add(value.slice('removed:'.length));
      }
    }
  }
  return { roots, approvals, removed, unfinished };
}

function catalogServer(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  account?: string
) {
  const value = storage.getItem(trustedServerKey) ?? '';
  let lastSaved = value;
  async function checkSession() {
    if (account !== undefined) {
      assertSession(await readSession(), account);
    }
  }
  function checkServer() {
    if ((storage.getItem(trustedServerKey) ?? '') !== value) {
      throw new PluginError('stale', 'Catalog changed. Reload to retry.');
    }
  }
  let imports: Promise<void> | undefined;
  return {
    value,
    checkServer,
    /** Delete saved revisions that no account needs. */
    pruneFiles: () =>
      catalogTransition(() =>
        whenFilesUnused(async () => {
          const references = savedReferences();
          // Another window may have changed the catalog since this start.
          if (references.roots.has(catalogRoot(value) ?? '')) {
            await pruneFiles(references);
          }
        })
      ),
    /**
     * Delete one removed plugin's files. The caller holds the catalog lock.
     * The next start deletes what other windows save or still use now.
     */
    async removeFiles(base: string) {
      localStorage.removeItem(unfinishedKey + base);
      await whenFilesUnused(() => pruneFiles(savedReferences(), base));
    },
    async checkInstall() {
      await checkSession();
      checkServer();
    },
    /**
     * Every import of one page load shares this lookup. Discovery has already
     * confirmed the account, and the session is read again before activation,
     * so only a confirmed change stops an import. A failed lookup does not.
     */
    checkImport() {
      imports ??= (async () => {
        if (account === undefined) {
          return;
        }
        const session = await readSession({ retry: false });
        if (session.kind !== 'unreachable') {
          assertSession(session, account);
        }
      })();
      return imports;
    },
    async save(address: string) {
      if (address && !catalogRoot(address)) {
        throw new Error('Invalid HTTPS catalog');
      }
      const expected = lastSaved;
      await catalogTransition(async () => {
        await checkSession();
        if ((storage.getItem(trustedServerKey) ?? '') !== expected) {
          throw new Error('Catalog changed. Reload to retry.');
        }
        if (address) {
          storage.setItem(trustedServerKey, address);
        } else {
          storage.removeItem(trustedServerKey);
        }
        lastSaved = address;
      });
    },
  };
}

export type CatalogServer = ReturnType<typeof catalogServer>;

const shiftWindowMs = 200;
const resumeKey = 'affine:plugins-on';

function shiftPressedAtStartup() {
  return new Promise<boolean>(resolve => {
    function finish(pressed: boolean) {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
      resolve(pressed);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.shiftKey) {
        finish(true);
      }
    }

    const timer = setTimeout(() => finish(false), shiftWindowMs);
    window.addEventListener('keydown', onKeyDown);
  });
}

export async function isSafeMode(api?: Desktop) {
  if (new URLSearchParams(location.search).get('plugins') === 'off') {
    return true;
  }
  if (!api || sessionStorage.getItem(resumeKey)) {
    return false;
  }
  return (await api.safeMode()) || shiftPressedAtStartup();
}

/** Leave safe mode. On desktop its cause lasts until the app is closed. */
export function restartWithPlugins() {
  const url = new URL(location.href);
  sessionStorage.setItem(resumeKey, '1');
  if (url.searchParams.has('plugins')) {
    url.searchParams.delete('plugins');
    location.replace(url);
  } else {
    location.reload();
  }
}

export function accountStorage() {
  let account = 'local';

  function scopedKey(key: string, owner = account) {
    return `extensions:${owner}:${key}`;
  }

  return {
    setAccount(id: string) {
      account = id;
    },
    getItem(key: string, owner?: string) {
      return localStorage.getItem(scopedKey(key, owner));
    },
    setItem(key: string, value: string, owner?: string) {
      localStorage.setItem(scopedKey(key, owner), value);
    },
    removeItem(key: string) {
      localStorage.removeItem(scopedKey(key));
    },
    keys() {
      const scope = scopedKey('');
      return Array.from(
        { length: localStorage.length },
        (_, index) => localStorage.key(index) ?? ''
      )
        .filter(key => key.startsWith(scope))
        .map(key => key.slice(scope.length));
    },
    /** Report what other windows save for the current account. */
    watch(changed: StorageWatcher) {
      if (typeof window === 'undefined') {
        return;
      }
      window.addEventListener('storage', event => {
        const scope = scopedKey('');
        if (
          event.storageArea === localStorage &&
          event.key?.startsWith(scope)
        ) {
          changed(
            event.key.slice(scope.length),
            event.oldValue,
            event.newValue
          );
        }
      });
    },
    /** Remove this key for every account on the device. */
    forget(key: string) {
      const keys = Array.from({ length: localStorage.length }, (_, index) =>
        localStorage.key(index)
      );
      for (const saved of keys) {
        if (saved?.startsWith('extensions:') && saved.endsWith(`:${key}`)) {
          localStorage.removeItem(saved);
        }
      }
    },
  };
}

export function setSourceEnabled(
  storage: Pick<Storage, 'setItem'>,
  id: string,
  enabled: boolean,
  source: Source
) {
  if (enabled && source.previousApproval) {
    storage.setItem(`rollback:${id}`, source.previousApproval);
  }
  const value = enabled ? source.approval : `disabled:${source.approval}`;
  storage.setItem(`enabled:${id}`, value);
  const unfinished = unfinishedKey + source.base;
  if (localStorage.getItem(unfinished) === source.approval) {
    localStorage.removeItem(unfinished);
  }
}

async function selectRevision(
  root: string,
  current: Source,
  storage: ReturnType<typeof accountStorage>,
  server: CatalogServer,
  saved: string | null
) {
  const { id } = current.manifest as Manifest;
  const approval = saved?.replace(/^disabled:/, '');
  if (!approval?.startsWith('sha256:')) {
    return current;
  }
  const changed = approval !== current.approval;
  const previous = changed ? approval : storage.getItem(`rollback:${id}`);
  if (!previous || previous === current.approval) {
    return current;
  }
  const cached = await cachedSource(root, id, previous).catch(() => undefined);
  if (!cached) {
    return current;
  }
  // An old approval is never an implicit pin. A rollback is valid only
  // while that exact catalog revision still lists the plugin on this server.
  const pinned =
    changed &&
    storage.getItem(`pin:${id}`) === `${previous}:${current.approval}`;
  if (changed && !pinned) {
    current.previousManifest = cached.manifest as Manifest;
    current.updateFrom = (cached.manifest as Manifest).version;
    current.previousApproval = previous;
    return current;
  }
  const selected = pinned ? cached : current;
  const alternate = pinned ? current : cached;
  selected.alternate = {
    action: pinned ? 'Update' : 'Roll back',
    manifest: alternate.manifest as Manifest,
    approval: alternate.approval,
    async apply(validate, options) {
      const decision = selected.savedApproval;
      const save = async () => {
        await server.checkInstall();
        options?.signal?.throwIfAborted();
        validate?.();
        if (
          decision !== selected.savedApproval ||
          storage.getItem(`enabled:${id}`) !== decision ||
          decision?.replace(/^disabled:/, '') !== selected.approval
        ) {
          throw new Error('Plugin approval changed. Reload to retry.');
        }
        if (pinned) {
          storage.removeItem(`pin:${id}`);
        } else {
          storage.setItem(`pin:${id}`, `${previous}:${current.approval}`);
        }
        storage.removeItem(`plugin:${id}:failures`);
        setSourceEnabled(
          storage,
          id,
          !decision.startsWith('disabled:'),
          alternate
        );
      };
      await server.checkInstall();
      await whileUsingFiles(async () => {
        await alternate.verifyFiles?.(options);
        await catalogTransition(save);
      });
    },
  };
  return selected;
}

/** What can still be switched off when nothing but its approval is left. */
function unreadSource(
  root: string,
  id: string,
  approval: string,
  platform: Platform
): Source {
  return {
    unread: true,
    manifest: {
      id,
      name: id,
      version: '0.0.0',
      sdkVersion,
      tier: 'stable',
      main: 'dist/renderer.js',
      platforms: [platform],
    },
    approval,
    base: new URL(`${id}/`, root).href,
    installed: false,
    enabled: false,
    assets: new Map(),
    load: () =>
      Promise.reject(new PluginError('unavailable', 'Plugins are off')),
  };
}

/**
 * Approved plugins that the saved catalog does not have, for example because
 * storage was full. A normal start gets them from the server and runs them, so
 * safe mode has to ask it too. Without an answer, any of them may run.
 */
async function findApproved(
  root: string,
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  known: Source[],
  errors: string[]
) {
  const found = new Set(
    known
      .filter(({ installed }) => installed)
      .map(({ manifest }) => (manifest as Manifest).id)
  );
  const missing = new Map<string, string>();
  for (const key of storage.keys()) {
    const id = key.replace(/^enabled:/, '');
    const approval = storage.getItem(key)?.replace(/^disabled:/, '') ?? '';
    if (
      id !== key &&
      !found.has(id) &&
      identifier.safeParse(id).success &&
      /^sha256:[a-f\d]{64}$/.test(approval)
    ) {
      missing.set(id, approval);
    }
  }
  if (!missing.size) {
    return [];
  }
  const listed = await listedSources(root, new Set(missing.keys())).catch(
    error => {
      errors.push(`Plugin catalog unavailable: ${errorText(error)}`);
      return undefined;
    }
  );
  return Promise.all(
    [...missing]
      .filter(([id]) => !listed || listed.has(id))
      .map(
        async ([id, approval]) =>
          listed?.get(id) ??
          (await cachedSource(root, id, approval).catch(() => undefined)) ??
          unreadSource(root, id, approval, platform)
      )
  );
}

export async function discoverSources(
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  errors: string[],
  /** Safe mode: use the catalog of the last start and load no plugin files. */
  { saved = false } = {}
) {
  const web = platform === 'web' || platform === 'mobile';
  // Resolve the account before reading its selected server. Never probe a
  // default URL, the application bundle or a previous desktop installation.
  const session = web ? await readSession() : undefined;
  if (session?.kind === 'unreachable') {
    errors.push(
      `Plugin loading deferred: session unavailable (${unreachableReasons[session.reason]}). Reload to retry.`
    );
    return { sources: [] };
  }
  const account = session && sessionAccount(session);
  if (account !== undefined) {
    storage.setAccount(account);
  }
  const settings = web ? storage : localStorage;
  const server = catalogServer(settings, account);
  const root = catalogRoot(server.value);
  if (!root) {
    return { sources: [], account, server };
  }
  let sources: Source[];
  try {
    sources = await discover(root, errors, {
      saved,
      async installed(id) {
        const approval = storage
          .getItem(`enabled:${id}`)
          ?.replace(/^disabled:/, '');
        return approval ? cachedSource(root, id, approval) : undefined;
      },
    });
  } catch (error) {
    errors.push(errorText(error));
    return { sources: [], account, server };
  }
  if (web) {
    // The account was confirmed moments ago. Only a confirmed change stops
    // startup here; the session is read again before any plugin activates.
    const latest = await readSession({ retry: false });
    if (latest.kind !== 'unreachable' && sessionAccount(latest) !== account) {
      errors.push('Plugin loading deferred: session changed. Reload to retry.');
      return { sources: [] };
    }
  }
  if (settings.getItem(trustedServerKey) !== server.value) {
    errors.push('Plugin loading deferred: catalog changed. Reload to retry.');
    return { sources: [] };
  }
  const select = async (current: Source) => {
    const { id } = current.manifest as Manifest;
    const { base, approval, verifyFiles } = current;
    if (verifyFiles) {
      // A download that is interrupted now continues after a restart.
      current.verifyFiles = options => {
        localStorage.setItem(unfinishedKey + base, approval);
        return verifyFiles(options);
      };
    }
    const saved = storage.getItem(`enabled:${id}`);
    const source = await selectRevision(root, current, storage, server, saved);
    source.enabled = saved === source.approval;
    source.savedApproval = saved;
    source.installed =
      source.enabled || saved === `disabled:${source.approval}`;
    source.removed = saved === `removed:${source.base}`;
    source.checkSession = server.checkInstall;
    source.checkImport = server.checkImport;
    // Another tab can disconnect or revoke approval during a slow download.
    source.checkApproval = () => {
      server.checkServer();
      if (storage.getItem(`enabled:${id}`) !== source.approval) {
        throw new PluginError(
          'stale',
          'Plugin approval changed. Reload to retry.'
        );
      }
    };
    return source;
  };
  sources = await Promise.all(sources.map(select));
  if (saved) {
    const found = await findApproved(root, platform, storage, sources, errors);
    const ids = new Set(found.map(({ manifest }) => (manifest as Manifest).id));
    sources = [
      ...sources.filter(({ manifest }) => !ids.has((manifest as Manifest).id)),
      ...(await Promise.all(found.map(select))),
    ];
  }
  return { sources, account, server };
}
