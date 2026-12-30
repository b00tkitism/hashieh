import { attachmentField } from '@affine/realtime/record-files';
import type { RecordCell } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
} from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import { invoke } from './lifetime';
import {
  type BulkChange,
  type BulkItem,
  type BulkResult,
  type BulkRow,
  type BulkRun,
  type BulkSource,
  bulkSource,
  inspectChange,
  parseChanges,
  previewSize,
  resultOf,
  saveChange,
} from './record-bulk-data';
import { bulkPlans, type BulkScope } from './record-bulk-scope';
import type { WorkspaceInfo } from './workspace';

type Step = 'preview' | 'review' | 'apply' | 'undo';
type Progress = { stage: Step; completed: number; total: number };
const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    onProgress: z
      .custom<(progress: Progress) => void>(fn => typeof fn === 'function')
      .optional(),
  })
  .strict();
type Options = z.infer<typeof options>;
type Change = { type: string; id: string } & (
  | { action: 'create'; values: Record<string, RecordCell> }
  | {
      action: 'update';
      version: string;
      values: Record<string, RecordCell | null>;
    }
);
type Outcome = {
  status: 'finished' | 'partial' | 'cancelled';
  items: BulkResult[];
  dispose: () => void;
  undo?: (input?: Options) => Promise<Outcome>;
};
type Batch = {
  workspace: WorkspaceInfo;
  changes: BulkChange[];
  preview?: BulkItem[];
  prefix?: string;
};
function progress(
  session: AccessSession,
  input: Options,
  stage: Step,
  completed: number,
  total: number
) {
  session.validate();
  const notify = input.onProgress;
  if (notify && !input.signal?.aborted)
    invoke(
      () => notify({ stage, completed, total }),
      'Record change progress failed'
    );
  session.validate();
}

/** One bounded page. Limit concurrent reads, preserve input order, and never
 * turn a rejected or skipped preview item into an approved change later. */
async function inspect(
  source: BulkSource,
  batch: Batch,
  session: AccessSession,
  input: Options,
  stage: 'preview' | 'review'
) {
  const rows: BulkRow[] = [];
  const total = batch.changes.length;
  progress(session, input, stage, 0, total);
  for (let index = 0; index < total; index += 4) {
    const chunk = await Promise.all(
      batch.changes.slice(index, index + 4).map(async (change, offset) => {
        const item = batch.preview?.[index + offset];
        if (item && item.status !== 'ready')
          return { item, change, before: {}, after: {} };
        return inspectChange(source, change, index + offset);
      })
    );
    rows.push(...chunk);
    progress(session, input, stage, rows.length, total);
  }
  previewSize(rows);
  return rows;
}

/** Refresh a reviewed row. With the same revision, a different projection
 * still invalidates the displayed comparison. */
async function current(
  source: BulkSource,
  row: BulkRow,
  results: BulkResult[]
) {
  const { item, change } = row;
  let latest: BulkRow;
  try {
    latest = await inspectChange(source, change, item.index);
  } catch (error) {
    if (
      !(error instanceof PluginError) ||
      !['unavailable', 'timeout', 'offline', 'version', 'limit'].includes(
        error.code
      )
    )
      throw error;
    results[item.index] = { ...item, status: 'failed', code: error.code };
    return false;
  }
  if (latest.item.status !== 'ready') {
    results[item.index] = resultOf(latest.item);
    return false;
  }
  if (
    JSON.stringify(row.before) !== JSON.stringify(latest.before) ||
    JSON.stringify(row.after) !== JSON.stringify(latest.after)
  ) {
    results[item.index] = { ...item, status: 'stale' };
    return false;
  }
  return true;
}

export function recordBulk(
  access: AccessContext,
  definition: BulkSource['spec'],
  run: BulkRun,
  confirm?: ConfirmChange
) {
  const plans = bulkPlans<Batch>(access);
  function source(batch: Batch, scope: BulkScope) {
    const ensure = (prefix: string) => {
      scope.check();
      batch.prefix ??= prefix;
      if (batch.prefix !== prefix) throw denied();
    };
    return bulkSource(
      batch.workspace,
      scope.session.signal,
      ensure,
      definition,
      run,
      scope.validFor
    );
  }

  function result(
    items: BulkResult[],
    cancelled: boolean,
    undo?: symbol
  ): Outcome {
    let status: Outcome['status'] = 'finished';
    if (cancelled) status = 'cancelled';
    else if (
      items.some(row => row.status !== 'unchanged' && row.status !== 'saved')
    )
      status = 'partial';
    return {
      status,
      items,
      ...(undo ? { undo: (input?: Options) => apply(undo, input) } : {}),
      dispose() {
        if (undo) plans.drop(undo);
      },
    };
  }

  async function apply(key: symbol, raw: Options = {}): Promise<Outcome> {
    const input = parse(options, raw);
    const { batch, scope } = plans.take(key);
    const { session } = scope;
    const undo = !batch.preview;
    const inverses: BulkChange[] = [];
    const forget = scope.cancelWith(input.signal);
    let results: BulkResult[] | undefined;
    let retained = false;
    let sending: number | undefined;
    try {
      input.signal?.throwIfAborted();
      scope.check();
      const records = source(batch, scope);
      const rows = await inspect(records, batch, session, input, 'review');
      const items = rows.map(({ item }) => resultOf(item));
      results = items;
      const ready = rows.filter(row => row.item.status === 'ready');
      if (!ready.length) return result(items, false);
      const accepted = await confirmedChange(
        access,
        session,
        confirm,
        async () => {
          session.validate();
          return {
            proposal: {
              kind: 'record-bulk',
              undo,
              rows: ready.map(
                ({ item: { id, type, action }, before, after }) => ({
                  id,
                  type,
                  action,
                  before,
                  after,
                })
              ),
            },
            authorize: async () => {
              session.validate();
              scope.check();
            },
            commit: async () => {
              // A dispatched write may have reached the server. Wait for its
              // acknowledgement even if the caller asks us to stop, then do
              // not send another. Revocation still ends authorization at once.
              forget();
              const stage = undo ? 'undo' : 'apply';
              progress(session, input, stage, 0, ready.length);
              for (const [index, row] of ready.entries()) {
                if (input.signal?.aborted) break;
                const valid = await current(records, row, items);
                session.validate();
                if (input.signal?.aborted) break;
                if (valid) {
                  const { result: saved, inverse } = await saveChange(
                    records,
                    row,
                    !session.core.local,
                    input.signal,
                    () => {
                      sending = row.item.index;
                    }
                  );
                  session.validate();
                  items[row.item.index] = saved;
                  sending = undefined;
                  if (inverse && !undo) inverses.push(inverse);
                }
                progress(session, input, stage, index + 1, ready.length);
                const { status, code } = items[row.item.index];
                if (
                  status === 'uncertain' ||
                  (status === 'failed' &&
                    (code === 'offline' ||
                      code === 'unavailable' ||
                      code === 'timeout'))
                )
                  break;
              }
              return {
                status: input.signal?.aborted
                  ? 'cancelled'
                  : items.some(
                        item =>
                          item.status === 'uncertain' ||
                          item.status === 'failed'
                      )
                    ? 'failed'
                    : 'finished',
              };
            },
          };
        }
      );
      session.validate();
      const restore = inverses.length
        ? plans.hold(
            {
              workspace: batch.workspace,
              changes: inverses.reverse(),
              prefix: batch.prefix,
            },
            scope
          )
        : undefined;
      retained = !!restore;
      return result(
        items,
        accepted === 'cancelled' || accepted.status === 'cancelled',
        restore
      );
    } catch (error) {
      const reason: unknown = session.signal.reason;
      if (
        results &&
        reason instanceof PluginError &&
        reason.code === 'offline'
      ) {
        if (sending !== undefined)
          results[sending] = {
            ...results[sending],
            status: 'uncertain',
            code: 'offline',
          };
        return result(results, false);
      }
      if (
        input.signal?.aborted &&
        results &&
        session.signal.reason === input.signal.reason
      )
        return result(results, true);
      throw error;
    } finally {
      forget();
      if (!retained) scope.close();
    }
  }

  function preview(key: symbol, items: BulkItem[]) {
    return {
      items: structuredClone(items),
      apply: (input?: Options) => apply(key, input),
      dispose: () => plans.drop(key),
    };
  }
  return {
    async previewBulk(
      ws: WorkspaceInfo,
      changes: readonly Change[],
      raw: Options = {}
    ) {
      const input = parse(options, raw);
      input.signal?.throwIfAborted();
      access.check('records.read');
      access.check('records.write');
      const parsed = parseChanges(changes);
      const usesFiles = parsed.some(change => {
        const spec = definition(change.type);
        return Object.keys(change.values).some(key =>
          attachmentField(spec, key)
        );
      });
      const scope = plans.begin(ws, usesFiles);
      const { session } = scope;
      const forget = scope.cancelWith(input.signal);
      let retained = false;
      try {
        const batch: Batch = {
          workspace: { id: session.workspace.id },
          changes: parsed,
        };
        await scope.watch();
        const rows = await inspect(
          source(batch, scope),
          batch,
          session,
          input,
          'preview'
        );
        session.validate();
        batch.preview = rows.map(({ item }) => item);
        const key = plans.hold(batch, scope);
        retained = true;
        return preview(key, batch.preview);
      } finally {
        forget();
        if (!retained) scope.close();
      }
    },
  };
}
