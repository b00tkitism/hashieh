import { discover } from './catalog';
import type { Desktop } from './desktop-bridge';
import type { Platform } from './manifest';
import type { Source } from './plugin';

export const trustedServerKey = 'affine:trusted-plugin-server';

// Older clients stored an origin. Also accept the exact directory or index
// URL so one catalog can be mounted under any HTTPS path on every client.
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

function catalogServer(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  account?: string
) {
  const value = storage.getItem(trustedServerKey) ?? '';
  return {
    value,
    async save(address: string) {
      if (address && !catalogRoot(address)) {
        throw new Error('Invalid HTTPS catalog');
      }
      if (account !== undefined && (await currentAccount()) !== account) {
        throw new Error('Session changed. Reload to retry.');
      }
      if (address) {
        storage.setItem(trustedServerKey, address);
      } else {
        storage.removeItem(trustedServerKey);
      }
    },
  };
}

export type CatalogServer = ReturnType<typeof catalogServer>;

const sessionTimeoutMs = 2_000;
const shiftWindowMs = 200;
const devReloadIntervalMs = 750;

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

function isDevCatalog(platform: Platform) {
  if ((platform !== 'web' && platform !== 'mobile') || !BUILD_CONFIG.debug) {
    return false;
  }
  const url = new URL(location.href);
  return (
    ['localhost', '127.0.0.1'].includes(url.hostname) &&
    url.searchParams.get('plugins') === 'dev'
  );
}

export function setSourceEnabled(
  storage: Pick<Storage, 'setItem'>,
  id: string,
  enabled: boolean,
  source: Source
) {
  storage.setItem(
    `enabled:${id}`,
    enabled ? (source.approval ?? 'true') : 'false'
  );
}

export async function discoverSources(
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  errors: string[]
) {
  // Capacitor recreates /plugins when it refreshes Cordova's shims.
  const native = platform === 'ios' || platform === 'android';
  const root = new URL(native ? '/affine-plugins/' : '/plugins/', location.href)
    .href;
  const web = platform === 'web' || platform === 'mobile';
  const sources: Source[] = [];

  async function appendCatalog(origin: string, remote: boolean) {
    try {
      const entries = await discover(platform, origin, errors, {
        remote,
        development: isDevCatalog(platform),
        existing: new Set(
          sources.map(source => (source.manifest as { id: string }).id)
        ),
      });
      sources.push(...entries);
    } catch (error) {
      errors.push(String(error));
    }
  }

  await appendCatalog(root, false);
  // Resolve web preferences before contacting a user-selected server, even
  // when the deployment has no catalog of its own.
  const account = web ? await currentAccount() : undefined;
  if (web && account === undefined) {
    errors.push(
      'Plugin loading deferred: session unavailable. Reload to retry.'
    );
    return { sources: [], root };
  }
  if (account !== undefined) {
    storage.setAccount(account);
  }
  const server = catalogServer(web ? storage : localStorage, account);
  const remote = catalogRoot(server.value);
  if (remote && remote !== root) {
    await appendCatalog(remote, true);
    if (web && (await currentAccount()) !== account) {
      errors.push('Plugin loading deferred: session changed. Reload to retry.');
      return { sources: [], root };
    }
  }
  for (const source of sources) {
    if (platform === 'desktop' && !source.approval) {
      continue;
    }
    const { id } = source.manifest as { id: string };
    const saved = storage.getItem(`enabled:${id}`);
    source.enabled = source.approval
      ? saved === source.approval
      : saved !== 'false';
    source.removed = !!source.approval && saved === `removed:${source.base}`;
  }
  return { sources, root, account, server };
}

export function watchDevCatalog(platform: Platform, root: string) {
  if (!isDevCatalog(platform)) {
    return;
  }

  const url = new URL('revision.json', root);
  let revision: string | undefined;
  async function refresh() {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      return;
    }
    const next = await response.text();
    if (revision !== undefined && next !== revision) {
      location.reload();
    }
    revision = next;
  }

  void refresh().catch(console.warn);
  window.setInterval(() => {
    void refresh().catch(console.warn);
  }, devReloadIntervalMs);
}
