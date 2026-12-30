import type { RecordData } from '@affine/realtime/records';

import {
  type AccessContext,
  type AccessSession,
  unavailable,
} from './access-session';
import { PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import { identity } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

type Page = { items: RecordData[]; validFor: number };
type Load = (session: AccessSession) => Promise<Page>;
type Sealed = {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
};

// Never place rows, a grant, or an encryption key in device storage. Keep
// at most four independently encrypted pages alive in the approved session.
async function seal({ items, validFor }: Page) {
  const count = items.length;
  const bytes = new TextEncoder().encode(JSON.stringify(items));
  try {
    if (bytes.length > 544 * 1024)
      throw new PluginError('limit', 'Choose a smaller page');
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      bytes
    );
    return { sealed: { key, iv, ciphertext }, count, validFor };
  } finally {
    bytes.fill(0);
  }
}

async function unseal(
  { key, iv, ciphertext }: Sealed,
  check: () => void
): Promise<RecordData[]> {
  const bytes = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext)
  );
  try {
    check();
    return JSON.parse(new TextDecoder().decode(bytes)) as RecordData[];
  } finally {
    bytes.fill(0);
  }
}

export function offlineRecords(access: AccessContext) {
  let live = 0;
  return async (
    workspace: WorkspaceInfo,
    signal: AbortSignal | undefined,
    load: Load
  ) => {
    signal?.throwIfAborted();
    if (live >= 4)
      throw new PluginError(
        'limit',
        'Dispose a cached page before opening another'
      );
    const scope = openReviewScope(
      access,
      workspace,
      () => {
        live--;
      },
      ['records.read', 'records.offline'],
      false
    );
    live++;
    const { session } = scope;
    const cancel = scope.cancelWith(signal);
    let sealed: Sealed | undefined;
    let closed = false;
    const dispose = () => {
      if (closed) return;
      closed = true;
      if (sealed) new Uint8Array(sealed.ciphertext).fill(0);
      sealed = undefined;
      globalThis.removeEventListener?.('online', dispose);
      session.signal.removeEventListener('abort', dispose);
      cancel();
      scope.close();
    };
    try {
      if (session.core.local || !globalThis.crypto?.subtle) throw unavailable();
      await scope.watch(true);
      session.signal.addEventListener('abort', dispose, { once: true });
      globalThis.addEventListener?.('online', dispose, { once: true });
      // Subtract time spent connecting, waiting for the reply, and sealing it.
      // Moving the wall clock back cannot extend an outstanding offline grant.
      const wall = Date.now();
      const elapsed = performance.now();
      const result = await seal(await load(session));
      const { validFor, count } = result;
      sealed = result.sealed;
      const expiresAt = wall + validFor;
      const deadline = elapsed + validFor;
      const check = () => {
        try {
          if (
            closed ||
            Date.now() < wall ||
            performance.now() < elapsed ||
            Date.now() >= expiresAt ||
            performance.now() >= deadline
          )
            throw new PluginError(
              'stale',
              'Reconnect to load a fresh record page'
            );
          scope.check();
          identity(access, session);
        } catch (error) {
          dispose();
          throw error;
        }
      };
      check();
      scope.validFor(
        Math.min(expiresAt - Date.now(), deadline - performance.now())
      );
      return Object.freeze({
        get count() {
          check();
          return count;
        },
        expiresAt,
        dispose,
        async read() {
          check();
          if (!sealed) throw unavailable();
          return unseal(sealed, check);
        },
      });
    } catch (error) {
      dispose();
      throw error;
    }
  };
}
