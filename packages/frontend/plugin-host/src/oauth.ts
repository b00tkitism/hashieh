import {
  type Callback,
  CallbackInbox,
  readCallback,
  signInLimitMs,
} from './callbacks';
import { PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';
import type { Platform } from './manifest';
import type { PluginSecrets, SecretOwner } from './secrets';
import { signInPanel } from './sign-in-panel';

export type Callbacks = {
  /** Resolves with the address the provider returned to. */
  wait(plugin: string, state: string): Promise<string | undefined>;
  /** The sign-in is over. Later answers to it reach nobody. */
  drop(plugin: string, state: string): void;
};

export type AuthPlatform = {
  redirectUri(plugin: string): string;
  callbacks: Callbacks;
  /**
   * Called synchronously from authorize(), because browsers only allow a
   * window during the user's click. `show` returns false if it was blocked.
   */
  open(): { show(url: string): boolean; close(): void };
};

/** Checks an address before it leaves the app. */
export function externalUrl(value: string, protocols: string[]) {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Reported below without the address, which can hold private data.
  }
  if (!url || !protocols.includes(url.protocol)) {
    throw new PluginError(
      'invalid',
      `Expected a full ${protocols.join(' or ')} URL`
    );
  }
  return url;
}

export function openExternal(
  value: string,
  platform: Platform,
  native?: (url: string) => void
) {
  const { href, protocol } = externalUrl(value, ['https:', 'http:', 'mailto:']);
  const mail = protocol === 'mailto:';
  if (native && !mail) {
    native(href);
    return;
  }
  const link = document.createElement('a');
  link.href = href;
  link.rel = 'noopener noreferrer';
  // A mail address in a new tab would leave that tab empty. Desktop opens
  // neither: it hands every new window to the system.
  if (!mail || platform === 'desktop') {
    link.target = '_blank';
  }
  link.click();
}

const channelName = 'affine-plugin-callback';

/**
 * The callback page and the app cannot rely on `window.opener`, which many
 * providers cut off. The page repeats its answer whenever an app tab says it
 * is ready, so a tab that reloaded meanwhile still receives it.
 */
export function browserCallbacks(): Callbacks {
  const open = new Map<string, () => void>();
  const drop = (_plugin: string, state: string) => {
    open.get(state)?.();
    const channel = new BroadcastChannel(channelName);
    channel.postMessage({ type: 'done', state });
    channel.close();
  };
  return {
    wait: (_plugin, state) =>
      new Promise(resolve => {
        open.get(state)?.();
        const channel = new BroadcastChannel(channelName);
        const finish = (address?: string) => {
          channel.close();
          open.delete(state);
          resolve(address);
        };
        open.set(state, finish);
        channel.onmessage = ({ data }) => {
          if (
            data?.type === 'callback' &&
            typeof data.address === 'string' &&
            readCallback(data.address)?.state === state
          ) {
            finish(data.address);
          }
        };
        channel.postMessage({ type: 'ready' });
      }),
    drop,
  };
}

function browserAuth(): AuthPlatform {
  return {
    redirectUri: () =>
      new URL(
        `${environment.subPath || '/'}plugin-callback.html`,
        location.origin
      ).href,
    callbacks: browserCallbacks(),
    open() {
      let page = window.open('', '_blank');
      let used = false;
      return {
        show(url) {
          if (used || !page || page.closed) {
            page?.close();
            page = window.open('', '_blank');
          }
          if (!page) {
            return false;
          }
          used = true;
          // The provider must not be able to navigate the app.
          page.opener = null;
          page.location.replace(url);
          return true;
        },
        close: () => page?.close(),
      };
    },
  };
}

const mobileInbox = new CallbackInbox();

/** Android and iOS call this for every plugin address that opens the app. */
export function receivePluginCallback(address: string) {
  return mobileInbox.receive(address);
}

export function authPlatform(
  platform: Platform,
  {
    scheme = 'affine',
    callbacks = mobileInbox,
    openExternal: native,
  }: {
    scheme?: string;
    callbacks?: Callbacks;
    openExternal?: (url: string) => void;
  } = {}
): AuthPlatform {
  if (platform === 'web' || platform === 'mobile') {
    return browserAuth();
  }
  return {
    redirectUri: plugin =>
      `${scheme}://plugin/${encodeURIComponent(plugin)}/callback`,
    callbacks,
    open: () => ({
      show(url) {
        openExternal(url, platform, native);
        return true;
      },
      close() {},
    }),
  };
}

export type AuthorizeRequest = {
  url: string;
  redirectParam?: string;
  redirectUri?: string;
  pkce?: boolean;
  signal?: AbortSignal;
};

export type AuthorizeResult = {
  params: Record<string, string>;
  redirectUri: string;
  codeVerifier?: string;
};

type Flow = Omit<AuthorizeResult, 'params'> & {
  state: string;
  expires: number;
};

type Resume = (result: AuthorizeResult) => unknown;

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

function cancelled() {
  return new DOMException('Sign-in cancelled', 'AbortError');
}

// The page that runs a sign-in holds this lock. Another tab, or this one after
// a reload, can take the sign-in over only when that page is gone.
function exclusively<T>(
  state: string,
  signal: AbortSignal,
  run: () => Promise<T>
): Promise<T> {
  const locks = globalThis.navigator?.locks;
  return locks
    ? locks.request(`affine:plugin-sign-in:${state}`, { signal }, run)
    : run();
}

export class PluginAuth {
  /** Sign-ins that authorize() is waiting for in this page. */
  private readonly live = new Set<string>();

  constructor(
    private readonly account: () => string,
    private readonly secrets: PluginSecrets,
    private readonly platform?: AuthPlatform
  ) {}

  private require() {
    if (!this.platform) {
      throw new PluginError('unavailable', 'Sign-in is unavailable here');
    }
    return this.platform;
  }

  private async forget(owner: SecretOwner, state: string) {
    this.platform?.callbacks.drop(owner.plugin, state);
    await this.secrets.store.delete(owner, `auth:${state}`);
  }

  /** Wait for the answer to one sign-in. The caller holds its lock. */
  private async answer(
    owner: SecretOwner,
    flow: Flow,
    signal: AbortSignal
  ): Promise<Callback> {
    const { callbacks } = this.require();
    let stop = () => {};
    const stopped = new Promise<never>((_, reject) => {
      const abort = () => reject(signal.reason);
      const timer = setTimeout(
        () =>
          reject(new PluginError('timeout', 'The sign-in was not finished')),
        flow.expires - Date.now()
      );
      signal.addEventListener('abort', abort, { once: true });
      stop = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      };
      if (signal.aborted) {
        abort();
      }
    });
    try {
      const address = await Promise.race([
        stopped,
        callbacks.wait(owner.plugin, flow.state),
      ]);
      const callback = address && readCallback(address);
      if (!callback || callback.state !== flow.state) {
        throw new PluginError('closed', 'The sign-in moved to another window');
      }
      return callback;
    } finally {
      stop();
    }
  }

  private async authorize(
    plugin: string,
    name: string,
    lifetime: Lifetime,
    check: () => void,
    request: AuthorizeRequest
  ): Promise<AuthorizeResult> {
    // Everything up to open() must stay synchronous to keep the user's click.
    check();
    const platform = this.require();
    const target = externalUrl(request.url, ['https:', 'http:']);
    const redirectParam = request.redirectParam ?? 'redirect_uri';
    const redirectUri =
      request.redirectUri === undefined
        ? platform.redirectUri(plugin)
        : externalUrl(request.redirectUri, ['https:', 'http:']).href;
    for (const key of [
      'state',
      'code_challenge',
      'code_challenge_method',
      redirectParam,
    ]) {
      if (!key || target.searchParams.has(key)) {
        throw new PluginError('invalid', `The host adds ${key || 'this'}`);
      }
    }
    const pkce = request.pkce ?? true;
    if (pkce && !globalThis.crypto?.subtle) {
      throw new PluginError('unavailable', 'Sign-in with PKCE needs HTTPS');
    }
    request.signal?.throwIfAborted();
    const page = platform.open();

    const owner = { plugin, account: this.account() };
    const controller = new AbortController();
    const signals = [controller.signal, lifetime.signal];
    if (request.signal) {
      signals.push(request.signal);
    }
    const signal = AbortSignal.any(signals);
    const flow: Flow = {
      state: random(),
      expires: Date.now() + signInLimitMs,
      redirectUri,
      ...(pkce ? { codeVerifier: random() } : {}),
    };
    this.live.add(flow.state);
    let panel: { dispose(): void } | undefined;
    try {
      return await exclusively(flow.state, signal, async () => {
        const added = new URLSearchParams({
          [redirectParam]: redirectUri,
          state: flow.state,
        });
        if (flow.codeVerifier) {
          const hash = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(flow.codeVerifier)
          );
          added.set('code_challenge', base64url(new Uint8Array(hash)));
          added.set('code_challenge_method', 'S256');
        }
        // Keep the author's part of the query exactly as written.
        target.search = [target.search.slice(1), String(added)]
          .filter(Boolean)
          .join('&');
        // Losing this only means that a restart ends the sign-in.
        await this.secrets.store
          .set(owner, `auth:${flow.state}`, JSON.stringify(flow))
          .catch(() => console.warn('Could not save an unfinished sign-in'));
        signal.throwIfAborted();
        const answer = this.answer(owner, flow, signal);
        // Reported by the await below, unless opening the page fails first.
        answer.catch(() => {});
        const opened = page.show(target.href);
        panel = signInPanel(lifetime, {
          plugin: name,
          host: target.host,
          opened,
          open: () => page.show(target.href),
          cancel: () => controller.abort(cancelled()),
        });
        const { params } = await answer;
        lifetime.assertActive();
        if (this.account() !== owner.account) {
          throw new PluginError(
            'stale',
            'The account changed during the sign-in'
          );
        }
        const { redirectUri: used, codeVerifier } = flow;
        return {
          params,
          redirectUri: used,
          ...(codeVerifier ? { codeVerifier } : {}),
        };
      });
    } catch (error) {
      page.close();
      throw error;
    } finally {
      this.live.delete(flow.state);
      panel?.dispose();
      await this.forget(owner, flow.state).catch(console.warn);
    }
  }

  /** Finish the sign-ins that outlived the page which started them. */
  private async resume(plugin: string, lifetime: Lifetime, fn: Resume) {
    const owner = { plugin, account: this.account() };
    const { store } = this.secrets;
    const saved = (await store.keys(owner)).filter(key =>
      key.startsWith('auth:')
    );
    await Promise.all(
      saved.map(async key => {
        const state = key.slice('auth:'.length);
        if (this.live.has(state) || lifetime.disposed) {
          return;
        }
        await exclusively(state, lifetime.signal, async () => {
          // Another tab may have finished it while this one waited.
          const value = await store.get(owner, key);
          if (value === undefined) {
            return;
          }
          try {
            const flow: Flow = JSON.parse(value);
            const { params } = await this.answer(owner, flow, lifetime.signal);
            const { redirectUri, codeVerifier } = flow;
            invoke(
              () =>
                fn({
                  params,
                  redirectUri,
                  ...(codeVerifier ? { codeVerifier } : {}),
                }),
              'Plugin sign-in handler failed'
            );
          } finally {
            await this.forget(owner, state);
          }
        }).catch(error => {
          const expired =
            error instanceof PluginError && error.code === 'timeout';
          if (!lifetime.disposed && !expired) {
            console.warn('Could not resume a sign-in', error);
          }
        });
      })
    );
  }

  context(plugin: string, name: string, lifetime: Lifetime, check: () => void) {
    // Unavailable platforms still have the member, so plugins can catch.
    const uri = this.platform?.redirectUri(plugin) ?? '';
    return {
      redirectUri: uri,
      authorize: (request: AuthorizeRequest) =>
        this.authorize(plugin, name, lifetime, check, request),
      onDidResume: (fn: Resume) => {
        check();
        const active = new Set([fn]);
        const subscription = lifetime.add(() => active.clear());
        if (this.platform) {
          this.resume(plugin, lifetime, result =>
            Promise.all([...active].map(run => run(result)))
          ).catch(console.warn);
        }
        return subscription;
      },
    };
  }
}
