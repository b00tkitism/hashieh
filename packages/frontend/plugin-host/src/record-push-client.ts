import { z } from 'zod';

import { unavailable } from './access-session';

const path = '/api/extension-push/';
const script = path + 'worker.js';
const status = z
  .object({
    enabled: z.boolean(),
    owned: z.boolean(),
    replaceable: z.boolean(),
    publicKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{87}$/)
      .nullable(),
  })
  .strict();
const stored = z.object({ enabled: z.boolean() }).strict();
export type PushStatus = {
  native?: 'android' | 'linux';
  supported: boolean;
  transport: 'unavailable' | 'configured' | 'disabled';
  permission: NotificationPermission | 'unsupported';
  enabled: boolean;
};

export function browserSupportsPush(origin: string | undefined) {
  return (
    !!origin &&
    !BUILD_CONFIG.isElectron &&
    !BUILD_CONFIG.isNative &&
    typeof window !== 'undefined' &&
    window.top === window &&
    window.isSecureContext &&
    window.location.origin === origin &&
    typeof Notification !== 'undefined' &&
    typeof navigator.serviceWorker?.register === 'function' &&
    typeof PushManager !== 'undefined'
  );
}

export function browserPush(
  origin: string,
  account: string,
  signal: AbortSignal,
  check: () => void
) {
  async function post(data: Record<string, unknown>) {
    check();
    const response = await fetch(origin + path + 'device', {
      method: 'POST',
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-affine-record-push': '1',
      },
      body: JSON.stringify({ ...data, account }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) throw unavailable();
    const result: unknown = await response.json();
    check();
    return result;
  }
  async function current() {
    const reg = await navigator.serviceWorker.getRegistration(path);
    if (
      reg?.scope !== origin + path ||
      reg.active?.scriptURL !== origin + script
    )
      return;
    return (await reg.pushManager.getSubscription()) ?? undefined;
  }
  const currentStatus = (enabled: boolean, key: string | null): PushStatus => ({
    supported: true,
    transport: key ? 'configured' : 'disabled',
    permission: Notification.permission,
    enabled: enabled && Notification.permission === 'granted',
  });
  async function inspect() {
    const subscription =
      Notification.permission === 'granted' ? await current() : undefined;
    const remote = status.parse(
      await post({ action: 'status', endpoint: subscription?.endpoint })
    );
    return {
      status: currentStatus(remote.enabled, remote.publicKey),
      key: remote.publicKey,
      owned: remote.owned ? subscription : undefined,
    };
  }
  async function ready() {
    check();
    const reg = await navigator.serviceWorker.register(script, {
      scope: path,
      updateViaCache: 'none',
    });
    if (reg.scope !== origin + path) throw unavailable();
    const worker = reg.active ?? reg.installing ?? reg.waiting;
    if (!worker || worker.scriptURL !== origin + script) throw unavailable();
    if (worker.state !== 'activated') {
      await new Promise<void>((resolve, reject) => {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
        function update() {
          if (
            worker?.state !== 'activated' &&
            worker?.state !== 'redundant' &&
            !timeout.aborted
          )
            return;
          worker?.removeEventListener('statechange', update);
          timeout.removeEventListener('abort', update);
          if (worker?.state === 'activated' && !timeout.aborted) resolve();
          else reject(unavailable());
        }
        worker.addEventListener('statechange', update);
        timeout.addEventListener('abort', update);
        update();
      });
    }
    check();
    return reg;
  }
  return {
    inspect,
    async disable(before: Awaited<ReturnType<typeof inspect>>) {
      const result = stored.parse(await post({ action: 'disable' }));
      if (result.enabled) throw unavailable();
      if (before.owned) await before.owned.unsubscribe().catch(() => false);
      return currentStatus(false, before.key);
    },
    async enable(key: string, permission: NotificationPermission) {
      check();
      if (permission !== 'granted' || Notification.permission !== 'granted')
        return currentStatus(false, key);
      const reg = await ready();
      let existing = await reg.pushManager.getSubscription();
      check();
      const bytes = Uint8Array.from(
        atob(key.replaceAll('-', '+').replaceAll('_', '/')),
        c => c.charCodeAt(0)
      );
      if (existing) {
        const remote = status.parse(
          await post({ action: 'status', endpoint: existing.endpoint })
        );
        if (remote.publicKey !== key || !remote.replaceable)
          throw unavailable();
        if (!remote.enabled) {
          // A rotated key or terminal provider response may leave this exact
          // scope with a stale browser subscription. Only a reviewed enable
          // can replace it, and only if nobody else owns the endpoint.
          check();
          if (!(await existing.unsubscribe())) throw unavailable();
          check();
          existing = null;
        }
      }
      const subscription =
        existing ??
        (await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: bytes,
        }));
      let saved = false;
      try {
        check();
        const active = subscription.options.applicationServerKey;
        if (
          !active ||
          active.byteLength !== bytes.length ||
          !new Uint8Array(active).every((v, i) => v === bytes[i]) ||
          Notification.permission !== 'granted'
        )
          throw unavailable();
        saved = stored.parse(
          await post({ action: 'enable', key, endpoint: subscription.endpoint })
        ).enabled;
        if (!saved) throw unavailable();
        return currentStatus(true, key);
      } finally {
        if (!saved && !existing)
          await subscription.unsubscribe().catch(() => false);
      }
    },
  };
}
