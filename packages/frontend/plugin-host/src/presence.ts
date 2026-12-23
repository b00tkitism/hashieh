import { PluginError } from './errors';
import { whileHidden } from './hidden-timer';
import { copy, type Json } from './json';
import { invoke } from './lifetime';
import {
  type Awareness,
  type AwarenessChange,
  blockField,
  presenceLimit,
  PresencePeers,
  type PresenceRole,
  type PresenceUpdate,
  sizeOf,
} from './presence-peers';

export type PresenceEnd =
  | 'replaced'
  | 'permission'
  | 'navigated'
  | 'removed'
  | 'disposed';
export type PresenceOptions = { role?: PresenceRole };
type Data = Record<string, Json>;

export type Followed = {
  /** End if something is no longer allowed. */
  check(): void;
  end(reason: PresenceEnd): void;
};
export type PresenceAccess = {
  /** The awareness of the note, or throws. Pass the role to publish. */
  open(blockId: string, role?: PresenceRole): Awareness;
  /** Calls `ended` once, when this may not go on or `end` is called. */
  follow(
    blockId: string,
    awareness: Awareness,
    role: PresenceRole | undefined,
    ended: (reason: PresenceEnd) => void
  ): Followed;
};

// Awareness drops a client after 30 seconds without a change.
const renewal = 10_000;
// About 30 updates per second, whatever the pointer does.
const interval = 33;

/** The same after a reload, so others can tell that this tab is back. */
let tabId: string | undefined;
function currentTab() {
  if (tabId === undefined) {
    const key = 'affine-plugin-presence-tab';
    tabId = crypto.randomUUID();
    try {
      tabId = sessionStorage.getItem(key) ?? tabId;
      sessionStorage.setItem(key, tabId);
    } catch {
      // Private modes can refuse storage. Then a reload is a new tab.
    }
  }
  return tabId;
}

type Session = {
  id: string;
  blockId: string;
  role: PresenceRole;
  data: Data;
  /** Check that it may go on, and send what waits. */
  renew(): void;
  end(reason: PresenceEnd): void;
};

/** Everything that one plugin publishes in one note. */
class Publisher {
  /** The newest last. */
  private readonly sessions = new Map<string, Session>();
  private readonly fields = new Set<string>();
  private pulse = 0;
  private away = false;
  private timer?: ReturnType<typeof setTimeout>;
  private stop?: () => void;
  private beat?: () => void;

  constructor(
    private readonly awareness: Awareness,
    private readonly field: string
  ) {}

  private message({ id, blockId, role, data }: Session) {
    return {
      ...data,
      blockId,
      session: id,
      __affinePulse: this.pulse,
      __affineTab: currentTab(),
      ...(role === 'viewer' && { __affineRole: role }),
    };
  }

  check(session: Session) {
    if (sizeOf(this.message(session)) > presenceLimit) {
      throw new PluginError('limit', 'Presence exceeds 8 KiB');
    }
  }

  private get newest() {
    return [...this.sessions.values()].at(-1);
  }

  private fieldOf(session: Session) {
    return this.newest === session
      ? this.field
      : blockField(this.field, session.blockId);
  }

  private write(session: Session) {
    const field = this.fieldOf(session);
    this.fields.add(field);
    this.awareness.setLocalStateField(field, this.message(session));
  }

  publish(session: Session) {
    if (!this.away) {
      this.write(session);
    }
  }

  owns(session: Session) {
    if (this.sessions.get(session.blockId) !== session) {
      return false;
    }
    const message = this.awareness.getLocalState()?.[this.fieldOf(session)];
    return (
      this.away ||
      (message as { session?: string } | undefined)?.session === session.id
    );
  }

  add(session: Session) {
    const { sessions } = this;
    const replaced = sessions.get(session.blockId);
    const previous = this.newest;
    sessions.delete(session.blockId);
    sessions.set(session.blockId, session);
    if (previous && previous !== replaced && !this.away) {
      // Others must find it in its new place before it leaves the old one.
      this.write(previous);
    }
    this.publish(session);
    if (this.fields.delete(blockField(this.field, session.blockId))) {
      this.clear(blockField(this.field, session.blockId));
    }
    replaced?.end('replaced');
    this.stop ??= this.start();
    this.renewIn(1000);
  }

  remove(session: Session) {
    if (this.sessions.get(session.blockId) !== session) {
      return;
    }
    const field = this.fieldOf(session);
    const owned = this.owns(session);
    this.sessions.delete(session.blockId);
    this.fields.delete(field);
    const next = this.newest;
    if (next && field === this.field && !this.away) {
      // Its new place first, as in `add`.
      this.write(next);
      this.fields.delete(blockField(field, next.blockId));
      this.clear(blockField(field, next.blockId));
    } else if (owned && !this.away) {
      this.clear(field);
    }
    if (!next) {
      this.stop?.();
      this.stop = undefined;
    }
  }

  private renewIn(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.beat?.(), ms);
  }

  private clear(field: string) {
    this.awareness.setLocalStateField(field, null);
  }

  private start() {
    // The sync bridge forwards awareness changes. An identical keepalive is
    // none, so idle peers would expire. Change one bit of the host's.
    const beat = () => {
      this.renewIn(renewal);
      this.pulse = 1 - this.pulse;
      [...this.sessions.values()].forEach(session => session.renew());
      if (this.newest) {
        this.publish(this.newest);
      }
    };
    this.beat = beat;
    const stopHidden = whileHidden(renewal, beat);
    // Others hear at once that the page has closed, if the message gets out.
    const leave = () => {
      this.away = true;
      this.fields.forEach(field => this.clear(field));
      this.fields.clear();
    };
    // The browser can also bring back the page as it was.
    const back = () => {
      if (this.away) {
        this.away = false;
        this.sessions.forEach(session => this.write(session));
        beat();
      }
    };
    const page = typeof window === 'undefined' ? undefined : window;
    page?.addEventListener('pagehide', leave);
    page?.addEventListener('pageshow', back);
    return () => {
      clearTimeout(this.timer);
      stopHidden();
      page?.removeEventListener('pagehide', leave);
      page?.removeEventListener('pageshow', back);
      this.away = false;
    };
  }
}

const publishers = new WeakMap<object, Map<string, Publisher>>();
function publisherOf(awareness: Awareness, field: string) {
  const plugins = publishers.get(awareness) ?? new Map<string, Publisher>();
  publishers.set(awareness, plugins);
  const publisher = plugins.get(field) ?? new Publisher(awareness, field);
  plugins.set(field, publisher);
  return publisher;
}

/** Awareness is transient. Nothing here is stored in the note. */
export function presence(field: string, access: PresenceAccess) {
  // Shared by those who only look and those who take part.
  function listen(
    blockId: string,
    awareness: Awareness,
    role: PresenceRole | undefined,
    callback: (update: PresenceUpdate) => void,
    closed?: () => void
  ) {
    const controller = new AbortController();
    const { signal } = controller;
    const peers = new PresencePeers(awareness, field, blockId);
    peers.readAll();
    let announced = false;
    const notify = () => {
      if (!signal.aborted) {
        announced = true;
        invoke(() => callback(peers.update()), 'Presence listener failed');
      }
    };
    const changed = ({ added, updated, removed }: AwarenessChange) => {
      if (peers.read([...added, ...updated, ...removed])) {
        notify();
      }
    };
    awareness.on('change', changed);
    const { check, end } = access.follow(blockId, awareness, role, reason => {
      awareness.off('change', changed);
      closed?.();
      controller.abort(reason);
    });
    // The caller has its session before the first call.
    queueMicrotask(() => {
      if (!announced) {
        notify();
      }
    });
    return {
      signal,
      check,
      end,
      dispose: () => end('disposed'),
      forget(id: string) {
        if (peers.forget(id)) {
          queueMicrotask(notify);
        }
      },
    };
  }

  return {
    peers(blockId: string) {
      const peers = new PresencePeers(access.open(blockId), field, blockId);
      peers.readAll();
      return peers.update().peers;
    },
    watch(blockId: string, callback: (update: PresenceUpdate) => void) {
      const awareness = access.open(blockId);
      const { signal, dispose, forget } = listen(
        blockId,
        awareness,
        undefined,
        callback
      );
      return { signal, dispose, forget };
    },
    join(
      blockId: string,
      callback: (update: PresenceUpdate) => void,
      { role = 'editor' }: PresenceOptions = {}
    ) {
      if (role !== 'editor' && role !== 'viewer') {
        throw new PluginError('invalid', `Unknown role ${String(role)}`);
      }
      const awareness = access.open(blockId, role);
      const publisher = publisherOf(awareness, field);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiting = false;
      const session: Session = {
        id: crypto.randomUUID(),
        blockId,
        role,
        data: {},
        renew() {
          if (isActive() && waiting) {
            waiting = false;
            publisher.publish(session);
          }
        },
        end: reason => listener.end(reason),
      };
      const listener = listen(blockId, awareness, role, callback, () => {
        clearTimeout(timer);
        publisher.remove(session);
      });
      const { signal, dispose, forget } = listener;
      const isActive = () => {
        listener.check();
        if (!signal.aborted && !publisher.owns(session)) {
          dispose();
        }
        return !signal.aborted;
      };
      // Pointers move more often than anyone can see. Send at most one update
      // per interval, and always the last one.
      const send = () => {
        waiting = false;
        publisher.publish(session);
        timer = setTimeout(() => {
          timer = undefined;
          if (waiting && isActive()) {
            send();
          }
        }, interval);
      };
      if (!signal.aborted) {
        publisher.add(session);
      }
      if (!isActive()) {
        throw new PluginError('closed', 'Presence session closed');
      }
      return {
        signal,
        forget,
        dispose,
        get active() {
          return isActive();
        },
        update(data: Data) {
          if (!isActive()) {
            throw new PluginError(
              'closed',
              `Presence session closed: ${String(signal.reason)}`
            );
          }
          const next = copy(data);
          publisher.check({ ...session, data: next });
          session.data = next;
          if (timer === undefined) {
            send();
          } else {
            waiting = true;
          }
        },
      };
    },
  };
}
