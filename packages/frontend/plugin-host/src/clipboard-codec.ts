import { Clipboard } from '@blocksuite/affine/std';

import type { copySlice } from './clipboard-blocks';
import { tooLarge } from './clipboard-rich';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';

const unavailable = () =>
  new PluginError('unavailable', 'Native clipboard compression unavailable');

/** Compress large snapshots in an isolated app worker, never on a UI thread.
 * A dedicated worker can be terminated even in the middle of native LZ. */
async function compress(json: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (json.length <= 32768) return Clipboard.compressSnapshot(json);
  if (typeof Worker === 'undefined') throw unavailable();
  let worker: Worker | undefined;
  try {
    const { createClipboardWorker } =
      await import('../../core/src/blocksuite/clipboard-worker');
    signal.throwIfAborted();
    worker = createClipboardWorker();
    const active = worker;
    return await abortable(
      signal,
      new Promise<string>((resolve, reject) => {
        active.onmessage = ({ data }: MessageEvent<unknown>) => {
          if (typeof data !== 'string' || !/^[a-zA-Z0-9+$-]+$/.test(data))
            reject(unavailable());
          else resolve(data);
        };
        active.onerror = event => {
          event.preventDefault();
          reject(unavailable());
        };
        active.onmessageerror = () => reject(unavailable());
        active.postMessage(json);
      })
    );
  } catch {
    signal.throwIfAborted();
    throw unavailable();
  } finally {
    worker?.terminate();
  }
}

export async function encodeSelection(
  slice: ReturnType<typeof copySlice>,
  files: Map<string, Blob>,
  signal: AbortSignal,
  check: () => void
) {
  const end = new AbortController();
  const pending = AbortSignal.any([signal, end.signal]);
  try {
    return await bounded(async () => {
      const { ClipboardAdapter } =
        await import('@blocksuite/affine/shared/adapters');
      pending.throwIfAborted();
      check();
      const encoded = await ClipboardAdapter.encodeSnapshot(
        slice.snapshot,
        files,
        () => {
          throw tooLarge();
        }
      );
      pending.throwIfAborted();
      check();
      const snapshot = await compress(
        JSON.stringify({ [ClipboardAdapter.MIME]: encoded }),
        pending
      );
      check();
      return Clipboard.snapshotHTML(snapshot, slice.html);
    });
  } finally {
    end.abort();
  }
}
