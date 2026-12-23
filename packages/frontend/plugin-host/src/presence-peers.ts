import { copy, type Json } from './json';

export type PresenceRole = 'editor' | 'viewer';
export type Peer = {
  id: string;
  name: string;
  userId?: string;
  avatarUrl?: string;
  color: string;
  role: PresenceRole;
  self: boolean;
  data: Record<string, Json>;
};
export type PresenceUpdate = {
  peers: Peer[];
  disconnected: { id: string; name: string; userId?: string; since: number }[];
};

type State = Record<string, unknown>;
/** The part of y-protocols' Awareness in use here. */
export type Awareness = {
  clientID: number;
  getStates(): Map<number, State>;
  getLocalState(): State | null;
  setLocalStateField(field: string, value: unknown): void;
  on(event: 'change', listener: (changes: AwarenessChange) => void): void;
  off(event: 'change', listener: (changes: AwarenessChange) => void): void;
};
export type AwarenessChange = Record<'added' | 'updated' | 'removed', number[]>;

/** Of one encoded message, both sent and received. */
export const presenceLimit = 8192;
export const sizeOf = (message: unknown) =>
  new TextEncoder().encode(JSON.stringify(message)).length;

/**
 * Awareness holds one value per field. The newest session of a plugin is in the
 * field with its ID, which is the only one that older clients read. Its other
 * sessions have a field for each block. `:` cannot occur in a plugin ID.
 */
export const blockField = (field: string, blockId: string) =>
  `${field}:${blockId}`;

const caretColors = 'purple,magenta,red,orange,green,blue,brown,grey'.split(
  ','
);
const caretColor = /^(var\(--affine-multi-players-[a-z]+\)|#[\da-f]{3,8})$/i;

function colorOf(chosen: unknown, person: string) {
  // The caret of this person has it already.
  if (typeof chosen === 'string' && caretColor.test(chosen)) {
    return chosen;
  }
  let hash = 0;
  for (const character of person) {
    hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  }
  return `var(--affine-multi-players-${caretColors[hash % caretColors.length]})`;
}

const text = (value: unknown, length: number) =>
  typeof value === 'string' && value.trim()
    ? value.slice(0, length)
    : undefined;

function webAddress(value: unknown) {
  const address = text(value, 2048);
  return address && /^https?:\/\/[^\s/]/i.test(address) ? address : undefined;
}

const isMessage = (value: unknown, blockId: string): value is State =>
  typeof value === 'object' && value !== null && 'blockId' in value
    ? value.blockId === blockId
    : false;

/** What the plugin of another client sent, without the host's own fields. */
function payload(message: State): Record<string, Json> {
  try {
    if (sizeOf(message) > presenceLimit) {
      return {};
    }
    return copy(
      Object.fromEntries(
        Object.entries(message).filter(
          ([key]) =>
            key !== 'blockId' &&
            key !== 'session' &&
            !key.startsWith('__affine')
        )
      )
    ) as Record<string, Json>;
  } catch {
    return {};
  }
}

type Known = {
  peer: Peer;
  tab?: string;
  seen: string;
  /** The tab has come back with another client and then left on purpose. */
  left?: boolean;
};
type Lost = PresenceUpdate['disconnected'][number] & { tab?: string };

const samePerson = (a: { userId?: string; name: string }, b: typeof a) =>
  a.userId === undefined && b.userId === undefined
    ? a.name === b.name
    : a.userId === b.userId;

/** The collaborators on one block, as one listener has seen them so far. */
export class PresencePeers {
  private readonly known = new Map<number, Known>();
  private readonly lost = new Map<number, Lost>();

  constructor(
    private readonly awareness: Awareness,
    private readonly field: string,
    private readonly blockId: string
  ) {}

  /** Look at these clients again. True if a plugin can see a difference. */
  read(clients: Iterable<number>) {
    let changed = false;
    for (const client of clients) {
      if (client !== this.awareness.clientID) {
        changed = this.readClient(client) || changed;
      }
    }
    return changed;
  }

  readAll() {
    return this.read(this.awareness.getStates().keys());
  }

  /** Stop listing somebody who disconnected. */
  forget(id: string) {
    return this.lost.delete(Number(id));
  }

  /** The listener may keep and change what it gets. */
  update(): PresenceUpdate {
    return {
      peers: [...this.known.values()].map(({ peer }) => ({
        ...peer,
        data: copy(peer.data),
      })),
      disconnected: [...this.lost.values()].map(({ tab: _, ...lost }) => lost),
    };
  }

  private readClient(client: number) {
    const { field, blockId, known, lost } = this;
    const previous = known.get(client);
    const state = this.awareness.getStates().get(client);
    const own = state?.[blockField(field, blockId)];
    const latest = state?.[field];
    const message = [own, latest].find(value => isMessage(value, blockId)) as
      | State
      | undefined;
    if (!state || !message) {
      // Disappearance alone cannot prove that a collaborator chose Leave.
      if (state && (own === null || latest === null || latest)) {
        // An old page of this tab may still have to time out.
        for (const other of previous ? this.sameTab(previous) : []) {
          other.left = true;
        }
        return known.delete(client) || lost.delete(client);
      }
      if (!previous) {
        return false;
      }
      known.delete(client);
      const { id, name, userId } = previous.peer;
      if (!previous.left && !this.sameTab(previous).length) {
        lost.set(client, {
          id,
          name,
          ...(userId !== undefined && { userId }),
          since: Date.now(),
          tab: previous.tab,
        });
      }
      return true;
    }
    const user = state.user as State | null | undefined;
    const userId = text(user?.id, 200);
    const avatarUrl = webAddress(user?.avatar);
    const name = text(user?.name, 100) ?? `Editor ${client}`;
    const me = this.awareness.getLocalState()?.user as State | undefined;
    const peer: Peer = {
      id: String(client),
      name,
      ...(userId !== undefined && { userId }),
      ...(avatarUrl !== undefined && { avatarUrl }),
      color: colorOf(state.color, userId ?? name),
      role: message.__affineRole === 'viewer' ? 'viewer' : 'editor',
      self: userId !== undefined && userId === me?.id,
      data: payload(message),
    };
    const tab = text(message.__affineTab, 100);
    const seen = JSON.stringify(peer);
    if (previous?.seen === seen) {
      previous.tab = tab;
      previous.left = false;
      return false;
    }
    known.set(client, { peer, tab, seen });
    lost.delete(client);
    for (const [other, gone] of lost) {
      // The same tab after a reload has a new client ID.
      if (tab !== undefined && gone.tab === tab && samePerson(gone, peer)) {
        lost.delete(other);
      }
    }
    return true;
  }

  /** Other clients that this person's tab has had, before or after a reload. */
  private sameTab(one: Known) {
    return [...this.known.values()].filter(
      other =>
        other !== one &&
        other.tab !== undefined &&
        other.tab === one.tab &&
        samePerson(other.peer, one.peer)
    );
  }
}
