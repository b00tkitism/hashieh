import type { AIPendingFailure } from './ai-pending-errors';
import { AIPendingCapacityError } from './ai-pending-errors';

export const AI_PENDING_MEMORY_LIMITS = Object.freeze({
  requestsPerOwner: 16,
  requests: 64,
  bytes: 64 * 1024 * 1024,
  settled: 256,
});

/** The server's message for a request that may have reached the chat. */
export type AIPendingDelivery = {
  readonly sessionId: string;
  readonly messageId: string;
};

/** A detached request that is not known to be saved. It never holds an editor. */
export type AIPendingEntry<Text, Payload> = {
  readonly owner: string;
  readonly workspace: string;
  readonly id: string;
  readonly createdAt: number;
  bytes: number;
  text: Text;
  images: File[];
  payload?: Payload;
  /** Grows with each change of the content, which can be while it is saved. */
  edition: number;
  /** It replaces a saved copy without the selection. */
  isAmended?: boolean;
  isPartial?: boolean;
  revision: number;
  attempt?: string;
  delivery?: AIPendingDelivery;
  failure?: AIPendingFailure;
  saving?: Promise<void>;
};

export class AIPendingMemory<Text, Payload> {
  private readonly entries = new Map<string, AIPendingEntry<Text, Payload>>();
  private readonly settled = new Set<string>();
  private bytes = 0;
  private guarded = false;

  constructor(private readonly onUnsavedChange?: (unsaved: boolean) => void) {}

  private readonly warnBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    // Older engines only show the prompt when returnValue is set.
    event.returnValue = true;
  };

  private key(owner: string, id: string) {
    return JSON.stringify([owner, id]);
  }

  get(owner: string, id: string) {
    return this.entries.get(this.key(owner, id));
  }

  has(entry: AIPendingEntry<Text, Payload>) {
    return this.get(entry.owner, entry.id) === entry;
  }

  add(entry: AIPendingEntry<Text, Payload>) {
    const owned = this.list(entry.owner).length;
    if (
      owned >= AI_PENDING_MEMORY_LIMITS.requestsPerOwner ||
      this.entries.size >= AI_PENDING_MEMORY_LIMITS.requests ||
      this.bytes + entry.bytes > AI_PENDING_MEMORY_LIMITS.bytes
    )
      throw new AIPendingCapacityError();
    this.entries.set(this.key(entry.owner, entry.id), entry);
    this.bytes += entry.bytes;
    this.updateGuard();
  }

  /** Changes the content of an entry, or nothing if that is too much. */
  replace(
    entry: AIPendingEntry<Text, Payload>,
    content: Pick<AIPendingEntry<Text, Payload>, 'text' | 'images' | 'bytes'>
  ) {
    const added = content.bytes - entry.bytes;
    if (this.bytes + added > AI_PENDING_MEMORY_LIMITS.bytes)
      throw new AIPendingCapacityError();
    this.bytes += added;
    Object.assign(entry, content, { payload: undefined });
    entry.edition++;
  }

  delete(entry: AIPendingEntry<Text, Payload>) {
    if (!this.has(entry)) return;
    this.entries.delete(this.key(entry.owner, entry.id));
    this.bytes -= entry.bytes;
    this.updateGuard();
  }

  /** Sent or discarded here, even if storage could not record a receipt. */
  settle(entry: AIPendingEntry<Text, Payload>) {
    this.delete(entry);
    this.settled.add(this.key(entry.owner, entry.id));
    const [oldest] = this.settled;
    if (this.settled.size > AI_PENDING_MEMORY_LIMITS.settled)
      this.settled.delete(oldest);
  }

  isSettled(owner: string, id: string) {
    return this.settled.has(this.key(owner, id));
  }

  list(owner: string) {
    return [...this.entries.values()].filter(entry => entry.owner === owner);
  }

  countElsewhere(owner: string, workspace: string) {
    return [...this.entries.values()].filter(
      entry => entry.workspace === workspace && entry.owner !== owner
    ).length;
  }

  clear() {
    this.entries.clear();
    this.settled.clear();
    this.bytes = 0;
    this.updateGuard();
  }

  private updateGuard() {
    const needed = this.entries.size > 0;
    if (needed === this.guarded) return;
    this.guarded = needed;
    this.onUnsavedChange?.(needed);
    if (typeof window === 'undefined') return;
    if (needed) window.addEventListener('beforeunload', this.warnBeforeUnload);
    else window.removeEventListener('beforeunload', this.warnBeforeUnload);
  }
}
