// Sign-in pages return to the app with a URL. Desktop keeps these in the main
// process and the other clients in the page, so this file uses no browser API.

/** How long a sign-in may take, and how long an early callback is kept. */
export const signInLimitMs = 15 * 60_000;

const maxReceived = 20;
const maxLength = 64 * 1024;

export type Callback = {
  plugin: string;
  state: string;
  /** What the provider returned, without the state. */
  params: Record<string, string>;
};

/**
 * Read a provider's answer from the address it returned to. Some answer in the
 * query and others in the fragment. Older WebViews cannot split an address with
 * an unknown scheme, so only the part after it is parsed.
 */
export function readCallback(address: string): Callback | undefined {
  const scheme = /^[a-z][a-z\d+.-]*:\/\//i.exec(address)?.[0];
  if (!scheme || address.length > maxLength) {
    return;
  }
  let url: URL;
  let plugin: string;
  try {
    url = new URL('https://' + address.slice(scheme.length));
    plugin = decodeURIComponent(
      /^\/([^/]+)\/callback\/?$/.exec(url.pathname)?.[1] ?? ''
    );
  } catch {
    return;
  }
  if (url.hostname !== 'plugin') {
    plugin = '';
  }
  const params = Object.fromEntries([
    ...new URLSearchParams(url.hash.slice(1)),
    ...url.searchParams,
  ]);
  const { state, ...rest } = params;
  return state ? { plugin, state, params: rest } : undefined;
}

/** Whether the app opened with a plugin's address, even a malformed one. */
export function isPluginAddress(address: string) {
  return /^[a-z][a-z\d+.-]*:\/\/plugin([/?#]|$)/i.test(address);
}

/**
 * Hands each answer to the sign-in that asked for it. An answer can arrive
 * before the page that asked is ready again, so unknown ones are kept for a
 * while. They are given to nobody unless a sign-in names their exact state.
 */
export class CallbackInbox {
  private readonly received = new Map<
    string,
    { address: string; expires: number }
  >();
  private readonly waiting = new Map<string, (address?: string) => void>();

  receive(address: string) {
    const callback = readCallback(address);
    if (!callback?.plugin) {
      return false;
    }
    this.expire();
    const key = this.key(callback.plugin, callback.state);
    this.received.delete(key);
    this.received.set(key, { address, expires: Date.now() + signInLimitMs });
    for (const oldest of this.received.keys()) {
      if (this.received.size <= maxReceived) {
        break;
      }
      this.received.delete(oldest);
    }
    this.waiting.get(key)?.(address);
    this.waiting.delete(key);
    return true;
  }

  /**
   * The answer stays here until drop(), because a page can reload just before
   * it reads the result. A later wait replaces an earlier one, which then
   * resolves without an answer.
   */
  wait(plugin: string, state: string): Promise<string | undefined> {
    this.expire();
    const key = this.key(plugin, state);
    this.waiting.get(key)?.();
    this.waiting.delete(key);
    const received = this.received.get(key);
    if (received) {
      return Promise.resolve(received.address);
    }
    return new Promise(resolve => this.waiting.set(key, resolve));
  }

  /** This sign-in has finished or was given up. */
  drop(plugin: string, state: string) {
    const key = this.key(plugin, state);
    this.waiting.get(key)?.();
    this.waiting.delete(key);
    this.received.delete(key);
  }

  private key(plugin: string, state: string) {
    return JSON.stringify([plugin, state]);
  }

  private expire() {
    for (const [key, { expires }] of this.received) {
      if (expires <= Date.now()) {
        this.received.delete(key);
      }
    }
  }
}
