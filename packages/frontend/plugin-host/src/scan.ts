import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { readBlocks } from './read-blocks';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

type Options = {
  ids?: string[];
  textRuns?: boolean;
  concurrency?: number;
  signal?: AbortSignal;
};

// Keep at most one small batch alive. Invalidations between a storage read
// and consumption are visible to the caller, including deletion and restore.
export function scanner(binding: WorkspaceBinding, lifetime: Lifetime) {
  return function scan(ws: WorkspaceInfo, options: Options = {}) {
    lifetime.assertActive();
    const workspace = binding.require(ws);
    const signals = [binding.session, lifetime.signal];
    if (options.signal) {
      signals.push(options.signal);
    }
    const signal = AbortSignal.any(signals);
    const { concurrency = 4, textRuns = false } = options;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
      throw new PluginError('invalid', 'Expected concurrency between 1 and 8');
    }
    const ids = [
      ...new Set(options.ids ?? workspace.docCollection.docs.keys()),
    ].filter(id => binding.hasDocument(id));
    async function read(batch: string[]) {
      const reads = Promise.allSettled(
        batch.map(id =>
          readBlocks(binding, lifetime, ws, id, undefined, textRuns, signal)
        )
      );
      let abort: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
        }
      });
      try {
        return await Promise.race([reads, cancelled]);
      } finally {
        if (abort) {
          signal.removeEventListener('abort', abort);
        }
      }
    }
    async function* results() {
      signal.throwIfAborted();
      for (let offset = 0; offset < ids.length; offset += concurrency) {
        signal.throwIfAborted();
        const batch = ids.slice(offset, offset + concurrency);
        const revisions = batch.map(id => binding.documentRevision(id));
        const reads = await read(batch);
        for (const [index, result] of reads.entries()) {
          signal.throwIfAborted();
          const id = batch[index];
          if (
            revisions[index] !== binding.documentRevision(id) ||
            !binding.hasDocument(id)
          ) {
            yield { id, status: 'changed' as const };
          } else if (result.status === 'rejected') {
            yield {
              id,
              status: 'error' as const,
              message: String(result.reason),
            };
          } else if (result.value === undefined) {
            yield { id, status: 'missing' as const };
          } else {
            yield { id, status: 'ready' as const, blocks: result.value };
          }
        }
        if (offset + concurrency < ids.length) {
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }
    }
    return results();
  };
}
