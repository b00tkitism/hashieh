/**
 * What this tab does with the requests that people sent. It is forgotten when
 * the page reloads, so a request that is still stored then was not delivered.
 */
type Activity = {
  readonly host: unknown;
  state: 'waiting' | 'sending';
  /** The chat that sends it as soon as it can. */
  holder?: object;
  expires?: ReturnType<typeof setTimeout>;
};

/** As long as a published request stays valid for a chat that opens. */
const UNCLAIMED_MILLISECONDS = 30_000;
/** After this, a request of another tab is not on its way any more. */
const FOREIGN_MILLISECONDS = 60_000;
const OWN_KEY = 'affine-ai-own-requests';

const active = new Map<string, Activity>();
const shown = new Map<string, () => boolean>();
const listeners = new Set<() => void>();

function notify() {
  for (const listener of Array.from(listeners)) listener();
}

function ownIds(): string[] {
  try {
    const ids: unknown = JSON.parse(sessionStorage.getItem(OWN_KEY) ?? '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

function expire(id: string, activity: Activity) {
  clearTimeout(activity.expires);
  activity.expires = setTimeout(() => {
    if (active.get(id) === activity) {
      active.delete(id);
      notify();
    }
  }, UNCLAIMED_MILLISECONDS);
}

export const pendingActivity = {
  /** A person sent it. The first chat of the `host` that is ready sends it. */
  announce(id: string, host: unknown) {
    const activity: Activity = { host, state: 'waiting' };
    active.set(id, activity);
    expire(id, activity);
    try {
      // Survives a reload, unlike the memory of this page.
      const ids = [...ownIds().filter(own => own !== id), id].slice(-32);
      sessionStorage.setItem(OWN_KEY, JSON.stringify(ids));
    } catch {}
    notify();
  },

  state(id: string) {
    return active.get(id)?.state;
  },

  isHeld(id: string, holder: object) {
    return active.get(id)?.holder === holder;
  },

  /** Keeps a waiting request for one chat, even if that is busy for long. */
  hold(id: string, holder: object, host: unknown) {
    const activity = active.get(id);
    if (activity?.state !== 'waiting') return false;
    if (activity.holder) return activity.holder === holder;
    const { isConnected } = (activity.host ?? {}) as { isConnected?: boolean };
    if (activity.host !== host && isConnected !== false) return false;
    activity.holder = holder;
    clearTimeout(activity.expires);
    return true;
  },

  start(id: string, holder: object) {
    const activity = active.get(id);
    if (activity?.state !== 'waiting' || activity.holder !== holder)
      return false;
    activity.state = 'sending';
    notify();
    return true;
  },

  end(id: string) {
    clearTimeout(active.get(id)?.expires);
    if (active.delete(id)) notify();
  },

  /** A chat shows the question itself, with its own Retry if it fails. */
  show(id: string, isShown: () => boolean) {
    shown.set(id, isShown);
  },

  isShown(id: string) {
    if (shown.get(id)?.()) return true;
    shown.delete(id);
    return false;
  },

  /** The chat is gone. Another one can still take what it had not sent. */
  release(holder: object) {
    for (const [id, activity] of active) {
      if (activity.holder !== holder || activity.state !== 'waiting') continue;
      activity.holder = undefined;
      expire(id, activity);
    }
  },

  /** How long another tab may still be sending it. */
  foreignFor({ id, createdAt }: { id: string; createdAt: number }) {
    const left = createdAt + FOREIGN_MILLISECONDS - Date.now();
    return left > 0 && !active.has(id) && !ownIds().includes(id) ? left : 0;
  },

  watch(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
