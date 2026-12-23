import { errorText, PluginError } from './errors';
import { abortable, type Lifetime } from './lifetime';
import { readBlocks } from './read-blocks';
import { callSignal, isDenied } from './read-permission';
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
    const signal = callSignal(binding, lifetime, options.signal);
    const { concurrency = 4, textRuns = false } = options;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) {
      throw new PluginError('invalid', 'Expected concurrency between 1 and 8');
    }
    const ids = [
      ...new Set(options.ids ?? workspace.docCollection.docs.keys()),
    ].filter(id => binding.hasDocument(id));
    async function* results() {
      signal.throwIfAborted();
      for (let offset = 0; offset < ids.length; offset += concurrency) {
        signal.throwIfAborted();
        const batch = ids.slice(offset, offset + concurrency);
        const revisions = batch.map(id => binding.documentRevision(id));
        const reads = await abortable(
          signal,
          Promise.allSettled(
            batch.map(id =>
              readBlocks(binding, lifetime, ws, id, undefined, textRuns, signal)
            )
          )
        );
        for (const [index, result] of reads.entries()) {
          signal.throwIfAborted();
          const id = batch[index];
          if (binding.hasDocument(id) && isDenied(binding, workspace, id)) {
            // Losing access also changes the revision. Say which it was.
            yield { id, status: 'denied' as const };
          } else if (
            revisions[index] !== binding.documentRevision(id) ||
            !binding.hasDocument(id)
          ) {
            yield { id, status: 'changed' as const };
          } else if (result.status === 'rejected') {
            yield {
              id,
              status: 'error' as const,
              message: errorText(result.reason),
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
