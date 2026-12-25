/**
 * What this tab does with the questions that people asked outside the chat. It
 * is forgotten when the page reloads, so a question that is still stored then
 * was not delivered. A lock tells the other tabs, and ends with this one.
 */
type Activity = {
  readonly host: unknown;
  state: 'preparing' | 'waiting' | 'sending';
  /** Its selection takes so long that the person has to know. */
  isSlow?: boolean;
  /** The chat that sends it as soon as it can. */
  holder?: object;
  expires?: ReturnType<typeof setTimeout>;
};

/** As long as a published request stays valid for a chat that opens. */
const UNCLAIMED_MILLISECONDS = 30_000;

const SLOW_MILLISECONDS = 500;

const active = new Map<string, Activity>();
const shown = new Map<string, () => boolean>();
const listeners = new Set<() => void>();
/** The locks of this tab, and whether another one has the lock. */
const locks = new Map<string, () => void>();
const foreign = new Map<string, boolean>();

function notify() {
  for (const listener of Array.from(listeners)) listener();
}

const lockName = (id: string) => `affine-ai-question:${id}`;

function lock(id: string) {
  if (locks.has(id) || !navigator.locks) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  locks.set(id, resolve);
  navigator.locks.request(lockName(id), () => promise).catch(() => {});
}

function unlock(id: string) {
  if (active.has(id) || shown.has(id)) return;
  locks.get(id)?.();
  locks.delete(id);
}

function setForeign(id: string, value: boolean) {
  if (foreign.get(id) === value) return;
  foreign.set(id, value);
  notify();
}

async function askOtherTabs(id: string) {
  const name = lockName(id);
  const isHeld = await navigator.locks.request(
    name,
    { mode: 'shared', ifAvailable: true },
    lock => !lock
  );
  setForeign(id, isHeld);
  if (!isHeld) return;
  // It is granted once the other tab has finished, or is gone.
  await navigator.locks.request(name, { mode: 'shared' }, () => {});
  setForeign(id, false);
}

function expire(id: string, activity: Activity) {
  clearTimeout(activity.expires);
  activity.expires = setTimeout(() => {
    if (active.get(id) === activity) pendingActivity.end(id);
  }, UNCLAIMED_MILLISECONDS);
}

export const pendingActivity = {
  /** A person asked it. Its selection may still have to be prepared. */
  prepare(id: string, host: unknown) {
    clearTimeout(active.get(id)?.expires);
    const activity: Activity = { host, state: 'preparing' };
    activity.expires = setTimeout(() => {
      activity.isSlow = true;
      notify();
    }, SLOW_MILLISECONDS);
    active.set(id, activity);
    lock(id);
    notify();
  },

  /** The first chat of the `host` that is ready sends it. */
  announce(id: string, host: unknown) {
    clearTimeout(active.get(id)?.expires);
    const activity: Activity = { host, state: 'waiting' };
    active.set(id, activity);
    lock(id);
    expire(id, activity);
    notify();
  },

  state(id: string) {
    return active.get(id)?.state;
  },

  isSlow(id: string) {
    return !!active.get(id)?.isSlow;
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
    if (!active.delete(id)) return;
    unlock(id);
    notify();
  },

  /** A chat shows the question itself, with its own Retry if it fails. */
  show(id: string, isShown: () => boolean) {
    shown.set(id, isShown);
  },

  isShown(id: string) {
    if (shown.get(id)?.()) return true;
    if (shown.delete(id)) unlock(id);
    return false;
  },

  /** The chat is gone. Another one can still take what it had not sent. */
  release(holder: object) {
    for (const [id, activity] of active) {
      if (activity.holder !== holder || activity.state !== 'waiting') continue;
      activity.holder = undefined;
      expire(id, activity);
    }
    for (const id of Array.from(shown.keys())) pendingActivity.isShown(id);
  },

  /** Another tab is doing something with it. Until that is known, also true. */
  isElsewhere(id: string) {
    if (!navigator.locks || locks.has(id)) return false;
    if (!foreign.has(id)) {
      foreign.set(id, true);
      askOtherTabs(id).catch(() => setForeign(id, false));
    }
    return !!foreign.get(id);
  },

  /** Another tab may have taken one of them since. */
  recheck(ids: readonly string[]) {
    for (const id of Array.from(foreign.keys())) {
      if (!ids.includes(id)) foreign.delete(id);
      else if (!foreign.get(id) && !locks.has(id))
        askOtherTabs(id).catch(() => {});
    }
  },

  watch(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
