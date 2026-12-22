import type { AIDraftState } from './ai-draft';
import {
  type AIPendingClaim,
  type AIPendingIdentity,
  type AIPendingOwner,
  type AIPendingStorage,
} from './ai-pending-storage';

export class AIPendingInbox {
  readonly owner: Readonly<AIPendingOwner>;

  constructor(
    private readonly storage: AIPendingStorage,
    owner: AIPendingOwner,
    readonly signal: AbortSignal,
    readonly isCurrent: () => boolean
  ) {
    this.owner = Object.freeze({ ...owner });
  }

  private assertCurrent() {
    this.signal.throwIfAborted();
    if (!this.isCurrent()) {
      throw new DOMException('Pending AI request owner changed', 'AbortError');
    }
  }

  private async run<Value>(
    operation: (signal: AbortSignal) => Promise<Value>,
    signal?: AbortSignal
  ) {
    this.assertCurrent();
    const lifetime = signal
      ? AbortSignal.any([this.signal, signal])
      : this.signal;
    lifetime.throwIfAborted();
    const result = await operation(lifetime);
    this.assertCurrent();
    lifetime.throwIfAborted();
    return result;
  }

  enqueue(
    identity: AIPendingIdentity,
    payload: AIDraftState,
    signal?: AbortSignal
  ) {
    return this.run(
      lifetime => this.storage.enqueue(this.owner, identity, payload, lifetime),
      signal
    );
  }

  list(signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.list(this.owner, lifetime),
      signal
    );
  }

  read(id: string, signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.read(this.owner, id, lifetime),
      signal
    );
  }

  claim(id: string, revision: number, signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.claim(this.owner, id, revision, lifetime),
      signal
    );
  }

  acknowledge(claim: AIPendingClaim, signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.acknowledge(this.owner, claim, lifetime),
      signal
    );
  }

  releaseUnsent(claim: AIPendingClaim, signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.releaseUnsent(this.owner, claim, lifetime),
      signal
    );
  }

  discard(id: string, revision: number, signal?: AbortSignal) {
    return this.run(
      lifetime => this.storage.discard(this.owner, id, revision, lifetime),
      signal
    );
  }

  watch(callback: () => void) {
    if (this.signal.aborted || !this.isCurrent()) return () => {};
    let active = true;
    const unwatch = this.storage.watch(() => {
      if (!active) return;
      if (this.signal.aborted || !this.isCurrent()) dispose();
      else callback();
    });
    const dispose = () => {
      if (!active) return;
      active = false;
      unwatch();
      this.signal.removeEventListener('abort', dispose);
    };
    this.signal.addEventListener('abort', dispose, { once: true });
    if (this.signal.aborted || !this.isCurrent()) dispose();
    return dispose;
  }
}
