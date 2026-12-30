import { transaction } from '@affine/realtime/record-commit';
import { attachmentField } from '@affine/realtime/record-files';
import {
  type RecordCell,
  recordId,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import {
  type BulkChange,
  type BulkRun,
  parseChanges,
} from './record-bulk-data';
import { openReviewScope } from './record-bulk-scope';
import type { recordTransactions } from './record-commit';
import { draftStore } from './record-draft-store';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Args = z.input<typeof options>;
const grants = ['records.read', 'records.write', 'records.drafts'] as const;
const state = (code: string) => {
  if (['stale', 'conflict', 'not_found'].includes(code))
    return 'conflict' as const;
  if (
    ['unavailable', 'timeout', 'closed', 'offline', 'disposed'].includes(code)
  )
    return 'uncertain' as const;
  return 'blocked' as const;
};

function validate(schema: RecordType, change: BulkChange) {
  const { values } = change;
  if (Object.keys(values).some(key => attachmentField(schema, key)))
    throw new PluginError(
      'invalid',
      'Stage attachments separately when connected'
    );
  const checked = validateRecord(schema, values);
  if (
    checked.issues.some(
      i =>
        i.code !== 'required' ||
        change.action === 'create' ||
        Object.hasOwn(values, i.field)
    )
  )
    throw new PluginError(
      'invalid',
      'Correct the record fields before saving a draft'
    );
  if (change.action === 'create') return { ...change, values: checked.values };
  const patch: Record<string, RecordCell | null> = {};
  for (const key of Object.keys(values))
    patch[key] = checked.values[key] ?? null;
  return { ...change, values: patch };
}

export function recordDrafts(
  access: AccessContext,
  definition: (type: string) => RecordType,
  scope: (session: AccessSession) => string,
  transactions: ReturnType<typeof recordTransactions>,
  run: BulkRun,
  confirm?: ConfirmChange
) {
  type Store = ReturnType<typeof draftStore>;
  async function open<T>(
    ws: WorkspaceInfo,
    opts: Args,
    work: (store: Store, session: AccessSession) => Promise<T>
  ) {
    const session = openAccess(access, ws, grants, parse(options, opts).signal);
    try {
      const store = draftStore(access, session);
      const value = await work(store, session);
      store.check();
      return value;
    } finally {
      session.dispose();
    }
  }
  function restore(
    session: AccessSession,
    draft: Awaited<ReturnType<Store['inspect']>>
  ) {
    const spec = definition(draft.change.type);
    if (spec.version !== draft.version)
      throw new PluginError(
        'version',
        'Reopen the original version of this record draft'
      );
    const change = validate(spec, draft.change);
    return change.action === 'create'
      ? change
      : { ...change, version: scope(session) + change.version };
  }
  return {
    async queue(ws: WorkspaceInfo, input: unknown, opts: Args = {}) {
      const [row] = parseChanges([input]);
      const spec = definition(row.type);
      const change = validate(spec, row);
      return open(ws, opts, async (store, session) => {
        if (change.action === 'update') {
          const base = scope(session);
          if (!change.version.startsWith(base)) throw stale();
          change.version = change.version.slice(base.length);
          const parts = change.version.split('.');
          if (
            parts.length !== 2 ||
            parts.some(part => !recordId.safeParse(part).success)
          )
            throw stale();
        }
        const { type, id, values } = change;
        // Use the effective transaction bound, including its envelope.
        parse(transaction, {
          retryKey: transactions.allocateRetryKey(),
          operations: [
            {
              type,
              id,
              version: spec.version,
              values,
              ...(change.action === 'update'
                ? { expected: change.version.split('.')[1] }
                : {}),
            },
          ],
        });
        return store.add(change, spec.version);
      });
    },
    list(ws: WorkspaceInfo, opts: Args = {}) {
      return open(ws, opts, store => store.list());
    },
    async recover(ws: WorkspaceInfo, token: string, opts: Args = {}) {
      return open(ws, opts, async (store, session) => {
        const draft = await store.inspect(parse(recordId, token));
        const change = restore(session, draft);
        const guard = openReviewScope(access, ws, () => {}, grants, true);
        const detach = guard.cancelWith(session.signal);
        try {
          await guard.watch();
          const spec = definition(change.type);
          const options = { signal: guard.session.signal };
          let prefix: string | undefined;
          const ensure = (current: string) => {
            guard.check();
            if (
              (prefix && prefix !== current) ||
              (change.action === 'update' &&
                !change.version.startsWith(current))
            )
              throw stale();
            prefix = current;
          };
          // A stored input never stands in for current permission. Recheck
          // every referenced target as well as each proposed writable field.
          for (const field of spec.fields) {
            const id = change.values[field.key];
            if (field.targetType && id != null) {
              await run(
                ws,
                definition(field.targetType),
                { action: 'get', id: parse(recordId, id), reviewTarget: true },
                options,
                undefined,
                ensure,
                {
                  before: () => {},
                  refused: () => {},
                  validFor: guard.validFor,
                }
              );
            }
          }
          try {
            await run(
              ws,
              spec,
              {
                action: 'get',
                id: change.id,
                writable: {
                  operation: change.action === 'create' ? 'create' : 'change',
                  fields: Object.keys(change.values),
                },
              },
              options,
              undefined,
              ensure,
              { before: () => {}, refused: () => {}, validFor: guard.validFor }
            );
          } catch (e) {
            if (
              !(
                change.action === 'create' &&
                e instanceof PluginError &&
                e.code === 'not_found'
              )
            )
              throw e;
          }
          if (!prefix) throw unavailable();
          if (
            JSON.stringify(await store.inspect(token)) !== JSON.stringify(draft)
          )
            throw stale();
          guard.check();
          return change;
        } finally {
          detach();
          guard.close();
        }
      });
    },
    async submit(ws: WorkspaceInfo, token: string, opts: Args = {}) {
      return open(ws, opts, async (store, session) => {
        if (globalThis.navigator?.onLine === false)
          throw new PluginError('offline', 'Reconnect to review a draft');
        const draft = await store.claim(parse(recordId, token));
        let outcome: Parameters<Store['finish']>[2] = 'uncertain';
        try {
          const change = restore(session, draft);
          const result = await transactions.commit(
            ws,
            { changes: [change], retryKey: draft.retryKey },
            { signal: session.signal }
          );
          outcome =
            result === 'cancelled'
              ? 'pending'
              : result.status === 'committed'
                ? 'committed'
                : state(result.code);
          return result;
        } catch (error) {
          if (error instanceof PluginError) outcome = state(error.code);
          throw error;
        } finally {
          // A cancelled or revoked session must not resurrect its earlier
          // namespace. A released caller can reconcile the expiring claim.
          if (!session.signal.aborted)
            await store.finish(token, draft.attempt.id, outcome);
        }
      });
    },
    async discard(ws: WorkspaceInfo, token: string, opts: Args = {}) {
      return open(ws, opts, async (store, session) => {
        const draft = await store.inspect(parse(recordId, token));
        if (
          draft.attempt &&
          draft.attempt.until > Date.now() &&
          draft.attempt.until <= Date.now() + 240000
        )
          throw new PluginError('busy', 'A draft review is already active');
        return confirmedChange(access, session, confirm, async () => ({
          proposal: {
            kind: 'record-discard',
            token,
            createdAt: draft.createdAt,
          },
          authorize: async () => store.check(),
          commit: () => store.discard(draft),
        }));
      });
    },
  };
}
