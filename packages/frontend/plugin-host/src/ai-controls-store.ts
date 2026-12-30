import { z } from 'zod';

import { AIError } from './ai-error';
import { type AIFinalStatus, finalStatuses } from './ai-outcomes';
import type { Host } from './host';
import { abortable, Signal } from './lifetime';
import { database, enqueue, read, transact } from './local-database';

// A reserved string key, outside all plugin collections (array keys). The
// account's plugin installation owns the database and uninstall removes it.
const controlKey = 'host:ai-controls:v1';
const dayMs = 86_400_000;
const maxRecords = 100;
export const maximumModels = 64;
export const modelId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    value =>
      !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value) &&
      value === value.trim()
  );
const count = z.number().int().min(0).max(10_000);
const ids = z
  .array(modelId)
  .min(1)
  .max(maximumModels)
  .refine(values => new Set(values).size === values.length);
const policy = z
  .object({
    dailyLimit: count,
    approvedModels: ids.nullable(),
  })
  .strict();
const stamp = z.number().int().nonnegative().safe();
const record = z.object({
  id: z.string().uuid(),
  version: z.string().min(1).max(256),
  at: stamp,
});
const usage = record
  .extend({
    kind: z.enum(['text', 'chat', 'search']),
    model: modelId.nullable(),
    status: z.enum(['started', 'complete', 'failed', 'cancelled']),
  })
  .strict();
const review = record
  .extend({
    kind: z.enum(['action', 'edit']),
    status: z.enum(finalStatuses),
  })
  .strict();

const stored = policy.extend({
  revision: z.string().uuid().nullable(),
  day: stamp,
  requestsToday: count,
  usage: z.array(usage).max(maxRecords),
  reviews: z.array(review).max(maxRecords),
});
export type AISettings = z.infer<typeof policy>;
export type AIControlsRecord = z.infer<typeof stored>;
export type AIUsageEntry = z.infer<typeof usage>;
export type AIHistoryEntry = AIUsageEntry | z.infer<typeof review>;

type Place = {
  db: string;
  extensionId: string;
  version: string;
  storage: Host['storage'];
  installed(): void;
};
export function aiPlace(
  host: Host,
  { id, version }: { id: string; version: string }
): Place {
  const entry = host.entries.get(id);
  const installation = entry?.installation;
  return {
    db: database(host.aiAccount ?? host.dataAccount, id),
    extensionId: id,
    version,
    storage: host.storage,
    installed() {
      if (
        !entry ||
        host.entries.get(id) !== entry ||
        !entry.source.installed ||
        entry.installation !== installation ||
        host.storage.getItem(`installation:${id}`) !== installation
      )
        throw new AIError('permission_denied');
    },
  };
}

function decode(raw: unknown): AIControlsRecord {
  const day = Math.floor(Date.now() / dayMs);
  if (raw === undefined)
    return {
      dailyLimit: 100,
      approvedModels: null,
      revision: null,
      day,
      requestsToday: 0,
      usage: [],
      reviews: [],
    };
  const row = stored.parse(raw);
  // Moving the local clock backwards must not renew an exhausted allowance.
  if (row.day < day) {
    row.day = day;
    row.requestsToday = 0;
  }
  return row;
}

/** Reads, increments and settings changes serialize across all open windows.
 * Read errors and unrecognised stored policies always fail closed. */
async function access<T>(
  { db, storage, installed }: Place,
  write: boolean,
  work: (row: AIControlsRecord) => T,
  signal?: AbortSignal
): Promise<T> {
  const check = () => {
    if (signal?.aborted) throw new AIError('cancelled');
    installed();
  };
  const job = async () => {
    check();
    // Non-browser hosts can run with only synchronous, in-process storage.
    if (typeof indexedDB === 'undefined' && typeof window === 'undefined') {
      const key = controlKey + ':' + db;
      const value = storage.getItem(key);
      const row = decode(value === null ? undefined : JSON.parse(value));
      const result = work(row);
      if (write) storage.setItem(key, JSON.stringify(row));
      return result;
    }
    const result = await transact(
      db,
      write ? 'readwrite' : 'readonly',
      async store => {
        const row = decode(await read<unknown>(store.get(controlKey)));
        check();
        const result = work(row);
        if (write) await read(store.put(row, controlKey));
        return result;
      },
      { strict: write, ready: () => !signal?.aborted }
    );
    if (!result) throw new AIError('cancelled');
    return result.value;
  };
  try {
    const pending = enqueue(db, job);
    // A settings read may be queued behind a large local collection write.
    // Once a dispatch has committed, the caller must still get its receipt.
    return signal && !write ? await abortable(signal, pending) : await pending;
  } catch (error) {
    if (signal?.aborted) throw new AIError('cancelled');
    if (error instanceof AIError) throw error;
    throw new AIError('unavailable');
  }
}

export const readAIControls = (place: Place, signal?: AbortSignal) =>
  access(place, false, row => row, signal);

export function publicControls(place: Place, row: AIControlsRecord) {
  return {
    dailyLimit: row.dailyLimit,
    approvedModels: row.approvedModels,
    requestsToday: row.requestsToday,
    resetsAt: (row.day + 1) * dayMs,
    usage: row.usage.map(({ kind, version, at, status, model }) => ({
      extensionId: place.extensionId,
      kind,
      version,
      at,
      status,
      model,
    })),
  };
}

type Notice = 'policy' | 'exhausted';
const changed = new Signal<{ db: string; notice: Notice }>();
let pageId: string | undefined;
function identity() {
  return (pageId ??= crypto.randomUUID());
}
function publish(db: string, notice: Notice) {
  changed.emit({ db, notice });
  const sender = channel(db);
  if (!sender) return;
  try {
    sender.postMessage({ sender: identity(), notice });
  } finally {
    sender.close();
  }
}
function channel(db: string) {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined')
    return;
  try {
    return new BroadcastChannel(controlKey + ':' + db);
  } catch {
    return;
  }
}
export function watchAIControls(
  { db }: Place,
  recheck: (notice: Notice) => void
) {
  const listener = channel(db);
  if (listener)
    listener.onmessage = event => {
      const { sender, notice } = event.data ?? {};
      if (
        sender !== identity() &&
        (notice === 'policy' || notice === 'exhausted')
      )
        recheck(notice);
    };
  const stop = changed.subscribe(({ db: key, notice }) => {
    if (key === db) recheck(notice);
  });
  return () => {
    stop();
    listener?.close();
  };
}

export async function saveAIControls(
  place: Place,
  expected: string | null,
  values: AISettings,
  check: () => void,
  signal: AbortSignal
) {
  const parsed = policy.safeParse(values);
  if (!parsed.success) throw new AIError('invalid_request');
  const row = await access(
    place,
    true,
    row => {
      check();
      if (row.revision !== expected) throw new AIError('conflict');
      Object.assign(row, parsed.data, { revision: crypto.randomUUID() });
      return row;
    },
    signal
  );
  publish(place.db, 'policy');
  return row;
}

export function checkBudget(row: AIControlsRecord) {
  if (row.requestsToday >= row.dailyLimit)
    throw new AIError('quota', undefined, {
      retryAfterMs: (row.day + 1) * dayMs - Date.now(),
    });
}

export function checkModel(row: AISettings, model: string | null) {
  if (row.approvedModels && (!model || !row.approvedModels.includes(model)))
    throw new AIError('permission_denied');
}

/** Charge once immediately before dispatch. Interrupting a stream can never
 * guarantee that the server stopped, so attempts are not refunded. */
export async function startAIUsage(
  place: Place,
  expected: string | null,
  kind: AIUsageEntry['kind'],
  model: string | null,
  check: () => void,
  signal: AbortSignal
) {
  const id = crypto.randomUUID();
  const exhausted = await access(
    place,
    true,
    row => {
      check();
      if (row.revision !== expected) throw new AIError('stale_context');
      checkBudget(row);
      checkModel(row, model);
      row.usage.unshift(
        usage.parse({
          kind,
          id,
          at: Date.now(),
          version: place.version,
          status: 'started',
          model,
        })
      );
      row.usage.length = Math.min(maxRecords, row.usage.length);
      row.requestsToday++;
      return row.requestsToday === row.dailyLimit;
    },
    signal
  );
  if (exhausted) publish(place.db, 'exhausted');

  return (status: Exclude<AIUsageEntry['status'], 'started'>) =>
    access(place, true, row => {
      const item = row.usage.find(item => item.id === id);
      if (item?.status === 'started') item.status = status;
    });
}

/** An unrelated chat must not change the plugin-visible usage list. The
 * native settings panel alone can read this independent review history. */
export function recordAIReview(
  place: Place,
  id: string,
  kind: 'action' | 'edit',
  status: AIFinalStatus
) {
  const at = Date.now();
  return access(place, true, row => {
    row.reviews = row.reviews.filter(item => item.id !== id);
    row.reviews.unshift(
      review.parse({ kind, id, at, status, version: place.version })
    );
    row.reviews.length = Math.min(maxRecords, row.reviews.length);
  });
}

/** A refresh may remove a model while it is still checked in a draft.
 * Every saved selection must remain visible and removable. */
export function modelChoices(
  models: readonly string[] | undefined,
  selected: readonly string[],
  approved?: readonly string[] | null
) {
  const ids = new Set([...(models ?? []), ...selected, ...(approved ?? [])]);
  return Array.from(ids, id => ({
    id,
    unavailable: models !== undefined && !models.includes(id),
  }));
}

/** The local allowance can change without a server or session change.
 * Only exhausted nonzero limits need a timer for midnight. */
export function watchAIAllowance(place: Place, notify: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  const schedule = () => {
    const current = ++revision;
    clearTimeout(timer);
    readAIControls(place)
      .then(row => {
        if (
          current !== revision ||
          !row.dailyLimit ||
          row.requestsToday < row.dailyLimit
        )
          return;
        const reset = (row.day + 1) * dayMs;
        const wake = () => {
          if (current !== revision) return;
          const remaining = reset - Date.now();
          if (remaining > 0)
            timer = setTimeout(wake, Math.min(remaining, dayMs));
          else notify();
        };
        wake();
      })
      .catch(() => {});
  };
  const stop = watchAIControls(place, () => {
    notify();
    schedule();
  });
  schedule();
  return () => {
    revision++;
    stop();
    clearTimeout(timer);
  };
}
