import type { Desktop } from '../types/preload';
import {
  cachedSource,
  discover,
  pruneFiles,
  type SavedReferences,
} from './catalog';
import {
  catalogTransition,
  whenFilesUnused,
  whileUsingFiles,
} from './catalog-lock';
import type { Manifest, Platform } from './manifest';
import type { Source } from './plugin';

export const trustedServerKey = 'affine:trusted-plugin-server';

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
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index) ?? '';
    const value = localStorage.getItem(key) ?? '';
    if (key === trustedServerKey || key.endsWith(`:${trustedServerKey}`)) {
      const root = catalogRoot(value);
      if (root) {
        roots.add(root);
      }
    } else if (/^extensions:.+:(enabled|rollback|pin):[^:]+$/.test(key)) {
      for (const [approval] of value.matchAll(/sha256:[a-f\d]{64}/g)) {
        approvals.add(approval);
      }
    }
  }
  return { roots, approvals };
}

function catalogServer(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  account?: string
) {
  const value = storage.getItem(trustedServerKey) ?? '';
  let lastSaved = value;
  async function checkSession() {
    if (account !== undefined && (await currentAccount()) !== account) {
      throw new Error('Session changed. Reload to retry.');
    }
  }
  function checkServer() {
    if ((storage.getItem(trustedServerKey) ?? '') !== value) {
      throw new Error('Catalog changed. Reload to retry.');
    }
  }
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
    /** Delete one removed plugin's files. The caller holds the catalog lock. */
    removeFiles: (base: string) =>
      whenFilesUnused(() => {
        const { approvals } = savedReferences();
        return pruneFiles({ roots: new Set(), approvals }, base);
      }),
    async checkInstall() {
      await checkSession();
      checkServer();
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

const sessionTimeoutMs = 2_000;
const shiftWindowMs = 200;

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
  if (!api) {
    return false;
  }
  return (await api.safeMode()) || shiftPressedAtStartup();
}

export function accountStorage() {
  let account = 'local';

  function scopedKey(key: string) {
    return `extensions:${account}:${key}`;
  }

  return {
    setAccount(id: string) {
      account = id;
    },
    getItem(key: string) {
      return localStorage.getItem(scopedKey(key));
    },
    setItem(key: string, value: string) {
      localStorage.setItem(scopedKey(key), value);
    },
    removeItem(key: string) {
      localStorage.removeItem(scopedKey(key));
    },
  };
}

export async function currentAccount(): Promise<string | undefined> {
  try {
    const response = await fetch('/api/auth/session', {
      cache: 'no-store',
      signal: AbortSignal.timeout(sessionTimeoutMs),
    });
    if (!response.ok) {
      return;
    }
    const session = await response.json();
    if (!session || typeof session !== 'object' || Array.isArray(session)) {
      return;
    }
    // AFFiNE serializes { user: undefined } as {} for anonymous requests.
    if (session.user === null || Object.keys(session).length === 0) {
      return 'local';
    }
    const id = session.user?.id;
    return typeof id === 'string' && id.trim() ? id : undefined;
  } catch {
    return;
  }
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

export async function discoverSources(
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  errors: string[]
) {
  const web = platform === 'web' || platform === 'mobile';
  // Resolve the account before reading its selected server. Never probe a
  // default URL, the application bundle or a previous desktop installation.
  const account = web ? await currentAccount() : undefined;
  if (web && account === undefined) {
    errors.push(
      'Plugin loading deferred: session unavailable. Reload to retry.'
    );
    return { sources: [] };
  }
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
    sources = await discover(root, errors);
  } catch (error) {
    errors.push(String(error));
    return { sources: [], account, server };
  }
  if (web && (await currentAccount()) !== account) {
    errors.push('Plugin loading deferred: session changed. Reload to retry.');
    return { sources: [] };
  }
  if (settings.getItem(trustedServerKey) !== server.value) {
    errors.push('Plugin loading deferred: catalog changed. Reload to retry.');
    return { sources: [] };
  }
  sources = await Promise.all(
    sources.map(async current => {
      const { id } = current.manifest as Manifest;
      const saved = storage.getItem(`enabled:${id}`);
      const source = await selectRevision(
        root,
        current,
        storage,
        server,
        saved
      );
      source.enabled = saved === source.approval;
      source.savedApproval = saved;
      source.installed =
        source.enabled || saved === `disabled:${source.approval}`;
      source.removed = saved === `removed:${source.base}`;
      source.checkSession = server.checkInstall;
      // Another tab can disconnect or revoke approval during a slow download.
      source.checkApproval = () => {
        server.checkServer();
        if (storage.getItem(`enabled:${id}`) !== source.approval) {
          throw new Error('Plugin approval changed. Reload to retry.');
        }
      };
      return source;
    })
  );
  return { sources, account, server };
}
