import {
  type RecordData,
  recordId,
  recordKey,
  type RecordType,
} from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied } from './access-session';
import { PluginError } from './errors';
import type { BulkRun } from './record-bulk-data';
import { openReviewScope } from './record-bulk-scope';
import type { WorkspaceInfo } from './workspace';

export const structuredReference = z
  .object({
    kind: z.literal('structured'),
    type: recordKey,
    id: recordId,
    titleField: recordKey,
    previewField: recordKey.optional(),
  })
  .strict();
export type StructuredReference = z.infer<typeof structuredReference>;
export type ReferenceData = {
  run: BulkRun;
  definition: (type: string) => RecordType;
};
type Snapshot = {
  reference: StructuredReference;
  version: string;
};

// Render only named, readable text. Missing and withheld values are
// indistinguishable. A UUID from a file or a relationship is never a title.
function label(value: unknown, limit: number) {
  if (typeof value !== 'string') throw denied();
  const text = value
    .replace(
      /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]+/gu,
      ' '
    )
    .trim();
  if (!text) throw denied();
  return text.slice(0, limit).replace(/[\ud800-\udbff]$/, '');
}

/** One access watch per visible page or card. Subscribe before resolving
 * any selected field. No document, record contents or callback crosses into
 * the native search index. The watch ends with the owning view. */
export async function liveReferences(
  context: AccessContext,
  data: ReferenceData,
  workspace: WorkspaceInfo,
  signal: AbortSignal,
  invalidate: () => void
) {
  signal.throwIfAborted();
  const scope = openReviewScope(
    context,
    workspace,
    () => {},
    ['records.read'],
    false
  );
  const { session } = scope;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function dispose() {
    clearTimeout(timer);
    if (!session.core.local) globalThis.removeEventListener?.('offline', close);
    signal.removeEventListener('abort', dispose);
    session.signal.removeEventListener('abort', close);
    scope.close();
  }
  function close() {
    dispose();
    if (!signal.aborted) invalidate();
  }
  signal.addEventListener('abort', dispose, { once: true });
  session.signal.addEventListener('abort', close, { once: true });
  try {
    if (!session.core.local) {
      globalThis.addEventListener?.('offline', close);
      scope.validFor(300000);
    }
    await scope.watch();
  } catch (error) {
    dispose();
    throw error;
  }

  // Ask the server for the same time-bound read used by reviewed links.
  // run() deducts transport time before applying any earlier grant expiry.
  async function fetchRow(spec: RecordType, id: string): Promise<RecordData> {
    const result = await data.run(
      workspace,
      spec,
      { action: 'get', id, reviewTarget: true },
      { signal: session.signal },
      undefined,
      scope.check,
      { before: scope.check, refused: () => {}, validFor: scope.validFor }
    );
    scope.check();
    if (result.status !== 'ok') throw denied();
    return result.record;
  }

  // Share the read of an identical type and ID only within one render.
  // Every click, mount confirmation and refresh uses a new reader.
  function reader() {
    const rows = new Map<string, Promise<RecordData>>();
    return async (reference: StructuredReference, expected?: string) => {
      scope.check();
      const { type, id, titleField, previewField } = reference;
      const spec = data.definition(type);
      const text = (key: string) =>
        spec.fields.some(field => field.key === key && field.kind === 'text');
      if (!text(titleField) || (previewField && !text(previewField)))
        throw denied();
      const key = type + '/' + id;
      let pending = rows.get(key);
      if (!pending) {
        pending = fetchRow(spec, id);
        rows.set(key, pending);
      }
      const row = await pending;
      scope.check();
      if (expected !== undefined && expected !== row.version)
        throw new PluginError('stale', 'The referenced record changed');
      return {
        version: row.version,
        title: label(row.values[titleField], 140),
        ...(previewField && { body: label(row.values[previewField], 2048) }),
      };
    };
  }
  // Policy and inherited-scope changes stop the view on receipt. Plain
  // edits and deletions can occur without a policy event. Re-read the exact
  // targets, including deleted scoped rows absent from the history head.
  function watch(items: Snapshot[]) {
    if (!items.length) return;
    const next = () => {
      timer = setTimeout(() => {
        const resolve = reader();
        Promise.all(items.map(item => resolve(item.reference, item.version)))
          .then(() => {
            if (!session.signal.aborted) next();
          })
          .catch(close);
      }, 15000);
    };
    scope.check();
    next();
  }
  return {
    reader,
    read: (target: StructuredReference, version?: string) =>
      reader()(target, version),
    watch,
    check: scope.check,
  };
}
