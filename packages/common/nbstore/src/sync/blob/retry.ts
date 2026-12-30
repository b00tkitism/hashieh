import { openDB } from 'idb';

import type { Connection } from '../../connection';

type Delay = { failures: number; until: number };
const maxDelay = 6 * 60 * 60 * 1000;

// Keep retry policy separate from the authoritative upload receipts. A
// missing or unavailable local queue must never prevent an upload.
export class RetryQueue {
  private readonly pending = new Map<string, Delay | undefined>();
  private readonly scope?: string;

  constructor(connection: Connection, peer: string) {
    if ('shareId' in connection && typeof connection.shareId === 'string') {
      this.scope = JSON.stringify([connection.shareId, peer]);
    }
  }

  private async storage<T>(
    key: string,
    action: (
      store: Awaited<ReturnType<typeof openDB>>,
      key: string[]
    ) => Promise<T>
  ) {
    if (!this.scope || typeof indexedDB === 'undefined') {
      return;
    }
    try {
      const db = await openDB('affine-blob-retries', 1, {
        upgrade: db => db.createObjectStore('delays'),
      });
      try {
        return await action(db, [this.scope, key]);
      } finally {
        db.close();
      }
    } catch {
      // Private or quota-limited storage: retain the in-process delay.
      return;
    }
  }

  async get(key: string) {
    if (!this.pending.has(key)) {
      const value: Delay | undefined = await this.storage(key, (db, id) =>
        db.get('delays', id)
      );
      if (!this.pending.has(key)) {
        this.pending.set(
          key,
          value &&
            Number.isSafeInteger(value.failures) &&
            value.failures > 0 &&
            value.until <= Date.now() + maxDelay
            ? value
            : undefined
        );
      }
    }
    return this.pending.get(key);
  }

  async failed(key: string) {
    const failures = Math.min(12, ((await this.get(key))?.failures ?? 0) + 1);
    const until = Date.now() + Math.min(maxDelay, 30_000 * 2 ** (failures - 1));
    const pending = { failures, until };
    this.pending.set(key, pending);
    await this.storage(key, (db, id) => db.put('delays', pending, id));
    return until;
  }

  async clear(key: string) {
    if (await this.get(key)) {
      this.pending.set(key, undefined);
      await this.storage(key, (db, id) => db.delete('delays', id));
    }
  }
}
