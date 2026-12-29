import { createRetryKey, retryKey } from '@affine/realtime/record-commit';
import { recordId } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import {
  database,
  enqueue,
  read,
  recordDraftKeys,
  transact,
} from './local-database';
import { type BulkChange, parseChanges } from './record-bulk-data';
import { identity } from './record-enrollment';

const state = z.enum(['pending', 'conflict', 'blocked', 'uncertain']);
const time = z.number().int().safe().nonnegative();
const meta = z
  .object({
    token: recordId,
    createdAt: time,
    state,
    version: z.number().int().positive(),
    retryKey: retryKey.optional(),
    attempt: z.object({ id: recordId, until: time }).strict().optional(),
    change: z.unknown(),
  })
  .strict();
type Draft = Omit<z.infer<typeof meta>, 'change'> & { change: BulkChange };
type Outcome = z.infer<typeof state>;
const max = 32;
const duration = 4 * 60_000;

function decode(value: unknown, token?: string): Draft {
  if (!value) throw new PluginError('not_found', 'Draft no longer exists');
  const parsed = meta.safeParse(value);
  if (!parsed.success || (token && parsed.data.token !== token))
    throw unavailable();
  return { ...parsed.data, change: parseChanges([parsed.data.change])[0] };
}
function active(draft: Draft) {
  const until = draft.attempt?.until;
  return !!until && until > Date.now() && until <= Date.now() + duration;
}
function status(draft: Draft) {
  const { token, createdAt, attempt } = draft;
  // An abandoned request may already have reached the server. Retain the
  // same retry key, including after a crash, never silently send it again.
  const state = attempt
    ? active(draft)
      ? ('review' as const)
      : ('uncertain' as const)
    : draft.state;
  return { token, createdAt, state };
}

export function draftStore(access: AccessContext, session: AccessSession) {
  if (typeof indexedDB === 'undefined') throw unavailable();
  const principal = identity(access, session);
  const id = principal.extensionId;
  const { entry, host } = access;
  const epoch = host.grants.draftEpoch(id, true);
  if (!epoch) throw denied();
  const name = database(host.dataAccount, id);
  function namespace() {
    const origin = session.core.access.serverOrigin();
    if (!origin) throw unavailable();
    return JSON.stringify([
      identity(access, session),
      session.workspace.flavour,
      origin,
      entry.installation,
    ]);
  }
  const user = namespace();
  const prefix = recordDraftKeys(epoch) + user + ':';
  const range = IDBKeyRange.bound(prefix, prefix + '\uffff');
  function check() {
    session.validate();
    if (
      host.storage.getItem('installation:' + id) !== entry.installation ||
      host.grants.draftEpoch(id) !== epoch ||
      namespace() !== user
    )
      throw denied();
  }
  function use<T>(
    mode: 'readonly' | 'readwrite',
    work: (store: IDBObjectStore) => Promise<T>
  ) {
    const execute = async () => {
      check();
      const done = await transact(
        name,
        mode,
        async store => {
          check();
          const value = await work(store);
          check();
          return value;
        },
        {
          strict: true,
          ready: () => {
            check();
            return true;
          },
        }
      );
      check();
      if (!done) throw unavailable();
      return done.value;
    };
    return mode === 'readwrite' ? enqueue(name, execute) : execute();
  }
  async function current(store: IDBObjectStore, token: string) {
    return decode(await read(store.get(prefix + token)), token);
  }
  return {
    check,
    async add(change: BulkChange, version: number) {
      return use('readwrite', async store => {
        if ((await read(store.count(range))) >= max)
          throw new PluginError('quota', 'Resolve pending record drafts first');
        const draft: Draft = {
          token: crypto.randomUUID(),
          createdAt: Date.now(),
          state: 'pending',
          change,
          version,
        };
        await read(store.add(draft, prefix + draft.token));
        return status(draft);
      });
    },
    list() {
      return use('readonly', async store => {
        const entries: unknown[] = await read(store.getAll(range, max + 1));
        if (entries.length > max) throw unavailable();
        return entries
          .map(item => status(decode(item)))
          .sort(
            (a, b) =>
              a.createdAt - b.createdAt || a.token.localeCompare(b.token)
          );
      });
    },
    inspect(token: string) {
      return use('readonly', store => current(store, token));
    },
    discard(snapshot: Draft) {
      return use('readwrite', async store => {
        const draft = await current(store, snapshot.token);
        if (active(draft) || JSON.stringify(snapshot) !== JSON.stringify(draft))
          throw stale();
        await read(store.delete(prefix + draft.token));
        return 'discarded' as const;
      });
    },
    claim(token: string) {
      return use('readwrite', async store => {
        const draft = await current(store, token);
        if (active(draft))
          throw new PluginError('busy', 'A draft review is already active');
        const attempt = {
          id: crypto.randomUUID(),
          until: Date.now() + duration,
        };
        const next = {
          ...draft,
          attempt,
          retryKey: draft.retryKey ?? createRetryKey(),
        };
        await read(store.put(next, prefix + token));
        return next;
      });
    },
    finish(token: string, attempt: string, result: Outcome | 'committed') {
      return use('readwrite', async store => {
        const draft = await current(store, token);
        if (draft.attempt?.id !== attempt) throw stale();
        if (result === 'committed') await read(store.delete(prefix + token));
        else {
          delete draft.attempt;
          if (result === 'pending') delete draft.retryKey;
          draft.state = result;
          await read(store.put(draft, prefix + token));
        }
      });
    },
  };
}
