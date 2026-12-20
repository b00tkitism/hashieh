import { discover } from './catalog';
import type { Desktop } from './desktop-bridge';
import type { Platform } from './manifest';
import type { Source } from './plugin';

export const trustedServerKey = 'affine:trusted-plugin-server';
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

async function currentAccount(): Promise<string> {
  try {
    const response = await fetch('/api/auth/session', {
      cache: 'no-store',
      signal: AbortSignal.timeout(sessionTimeoutMs),
    });
    const session = await response.json();
    return session.user?.id ?? 'local';
  } catch {
    // A standalone frontend has no session endpoint.
    return 'local';
  }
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
  const session = web ? currentAccount() : undefined;
  const sources: Source[] = [];

  async function appendCatalog(origin: string, remote: boolean) {
    try {
      const entries = await discover(platform, origin, storage, errors, remote);
      sources.push(...entries);
    } catch (error) {
      errors.push(String(error));
    }
  }

  await appendCatalog(root, false);
  const remote = native && localStorage.getItem(trustedServerKey);
  if (remote) {
    try {
      const url = new URL(remote);
      if (url.protocol === 'https:' && !url.username && !url.password) {
        await appendCatalog(new URL('/plugins/', url).href, true);
      }
    } catch (error) {
      errors.push(String(error));
    }
  }

  // Discover files concurrently with the account lookup. Wait only when
  // preferences will affect activation, and read them in the correct account.
  const account = sources.length ? await session : undefined;
  if (account !== undefined) {
    storage.setAccount(account);
    for (const source of sources) {
      const { id } = source.manifest as { id: string };
      source.enabled = storage.getItem(`enabled:${id}`) !== 'false';
    }
  }
  return { sources, root, account };
}

export function watchDevCatalog(platform: Platform, root: string) {
  if (
    platform === 'desktop' ||
    !['localhost', '127.0.0.1'].includes(location.hostname) ||
    new URLSearchParams(location.search).get('plugins') !== 'dev'
  ) {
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
