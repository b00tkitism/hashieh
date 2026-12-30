import { SemVer } from 'semver';
import { z } from 'zod';

import type { Host } from './host';
import { abortable, Signal } from './lifetime';
import { database, enqueue, read, transact } from './local-database';
import { capability } from './manifest';
import type { Entry } from './plugin';

// A reserved string key cannot collide with [workspace, collection, record].
// The host's existing per-account, per-extension database is erased on removal.
const key = 'host:access-audit:v1';
const capacity = 100;
const retention = 30 * 24 * 60 * 60_000;
const maxPending = 64;
const grant = z.union([capability, z.literal('ai.tools.network')]);
const kinds = z.enum([
  'activation',
  'permission',
  'note-access',
  'fetch',
  'socket',
  'external',
  'signin',
  'review',
  'workspace',
  'backup',
]);
const action = z.enum([
  'append',
  'copy-request',
  'record-access',
  'storage-archive',
  'storage-restore',
  'record-archive',
  'record-import-files',
  'record-delivery',
  'record-follow',
  'record-job',
  'record-approval',
  'record-connection',
  'record-sync',
  'record-migration',
  'record-bulk',
  'record-discard',
  'record-persist',
  'record-remove',
  'record-view',
  'record-edge',
  'record-submission',
  'remember-directory',
  'ai-conversation',
  'native-action',
  'system-shortcut',
  'readwise-import',
  'sync-retry',
  'layout-close',
  'native-export',
  'native-import',
  'inline-object',
  'copy-selection',
  'canvas-export',
  'move-block',
  'native-embed',
  'find-replace',
  'editor-preference',
  'template-defaults',
  'mention',
  'restore-history',
  'membership',
  'invitation-link',
  'document-grant',
  'permanent-deletion',
  'publish',
  'change-mode',
  'copy-link',
  'revoke-link',
  'choose',
  'create',
  'open',
  'export',
  'import',
  'recover',
]);
const detail = z.enum([
  'grant',
  'revoke',
  'change',
  'remove',
  'invite',
  'approve',
  'dismiss',
  'role',
  'generate',
  'renew',
  'copy',
  'tray',
  'shortcut',
  'deepLink',
  'run',
  'badge',
  'file',
  'pdf',
  'png',
  'svg',
  'print',
  'archive',
  'tab',
  'pane',
  'workspace',
  'current',
  'selected',
  'collection',
  'folder',
  'local',
  'note',
]);
const status = z.enum([
  'started',
  'granted',
  'refused',
  'revoked',
  'approved',
  'cancelled',
  'failed',
  'finished',
  'skipped',
]);

// Only canonical ASCII hosts, including bracketed IPv6 and optional port.
// Recheck persisted data too. No URL structure, userinfo, path or query.
const destination = z
  .string()
  .max(260)
  .refine(value => {
    try {
      return ['https://', 'http://'].some(prefix => {
        const url = new URL(prefix + value);
        return url.host === value && url.hostname.length > 0;
      });
    } catch {
      return false;
    }
  });
const item = z
  .object({
    id: z.string().uuid(),
    at: z.number().int().nonnegative().safe().max(8.64e15),
    version: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+\.\d+$/),
    kind: kinds,
    status,
    approved: z.boolean().optional(),
    permissions: z.array(grant).max(128).optional(),
    action: action.optional(),
    detail: detail.optional(),
    hosts: z.array(destination).max(21).optional(),
  })
  .strict();
const stored = z
  .object({
    revision: z.string().uuid().nullable(),
    items: z.array(item).max(capacity),
  })
  .strict();

export type AccessItem = z.infer<typeof item>;
export type AccessActivity = Omit<AccessItem, 'id' | 'at' | 'version'>;
export type AccessStatus = AccessItem['status'];
type History = z.infer<typeof stored>;
type Health = {
  db: string;
  missed: boolean;
  pending: number;
  cleared: Signal<void>;
};
const states = new WeakMap<Entry, Health>();

export function auditVisible(host: Host, entry: Entry) {
  return (
    !!entry.source.installed &&
    !host.isShared &&
    host.entries.get(entry.manifest.id) === entry
  );
}

function place(host: Host, entry: Entry) {
  const { id } = entry.manifest;
  const { installation } = entry;
  const account = host.dataAccount;
  const db = database(account, id);
  let current = states.get(entry);
  if (!current || current.db !== db) {
    current = { db, missed: false, pending: 0, cleared: new Signal<void>() };
    states.set(entry, current);
  }
  const health = current;
  const valid = () => {
    try {
      return (
        auditVisible(host, entry) &&
        host.dataAccount === account &&
        entry.installation === installation &&
        host.storage.getItem('installation:' + id) === installation
      );
    } catch {
      return false;
    }
  };
  return { db, health, valid };
}
type Place = ReturnType<typeof place>;

function decode(raw: unknown): History {
  if (raw === undefined) return { revision: null, items: [] };
  return stored.parse(raw);
}

// Admission, replacement and clear use a single transaction across windows.
// No workspace is loaded or created by a history operation.
async function update<T>(
  target: Place,
  work: (history: History) => T,
  signal?: AbortSignal
): Promise<T> {
  const check = () => {
    signal?.throwIfAborted();
    if (!target.valid()) throw new Error('Access history unavailable');
  };
  const job = async () => {
    check();
    const result = await transact(
      target.db,
      'readwrite',
      async store => {
        const row = decode(await read<unknown>(store.get(key)));
        check();
        const previous = row.revision;
        // A disabled extension may never write again. Opening the history
        // must retire expired rows on disk even when no events remain.
        const cutoff = Date.now() - retention;
        const fresh = row.items.filter(event => event.at >= cutoff);
        if (fresh.length !== row.items.length) {
          row.items = fresh;
          row.revision = crypto.randomUUID();
        }
        const value = work(row);
        if (previous !== row.revision)
          await read(store.put(stored.parse(row), key));
        return value;
      },
      { ready: () => !signal?.aborted && !!target.valid() }
    );
    check();
    if (!result) throw new Error('Access history unavailable');
    return result.value;
  };
  const pending = enqueue(target.db, job);
  return signal ? abortable(signal, pending) : pending;
}

function queue(target: Place, work: (history: History) => void) {
  const { health } = target;
  if (health.pending >= maxPending) {
    health.missed = true;
    return;
  }
  health.pending++;
  update(target, work)
    .catch(() => {
      health.missed = true;
    })
    .finally(() => {
      health.pending--;
    })
    .catch(() => {});
}

const grants = (entry: AccessItem) =>
  entry.kind === 'activation' ||
  entry.kind === 'permission' ||
  (entry.kind === 'note-access' && !entry.action);
function append(history: History, event: AccessItem) {
  // A noisy outbound service must not evict the last grant decisions.
  if (event.kind === 'activation') {
    const last = history.items.find(row => row.kind === 'activation');
    if (
      last &&
      last.version === event.version &&
      JSON.stringify(event.permissions) === JSON.stringify(last.permissions)
    )
      return;
  }
  history.items.unshift(event);
  if (history.items.length > capacity) {
    const trimGrants = history.items.filter(grants).length > 32;
    const discard = history.items.findLastIndex(
      row => grants(row) === trimGrants
    );
    history.items.splice(discard, 1);
  }
  history.revision = crypto.randomUUID();
}

export type AccessReceipt = (patch: Partial<AccessActivity>) => void;

// All recording paths are best-effort, including an exhausted quota, a closed
// database and a page that is ending. The user sees the gap in Settings.
export function recordAccess(
  host: Host,
  entry: Entry,
  activity: AccessActivity
): AccessReceipt {
  const skip: AccessReceipt = () => {};
  let target: Place | undefined;
  try {
    if (!entry.source.installed || host.isShared) return skip;
    const here = place(host, entry);
    target = here;
    if (!here.valid()) return skip;
    if (!globalThis.indexedDB) {
      here.health.missed = true;
      return skip;
    }
    const release = new SemVer(entry.manifest.version);
    const version = [release.major, release.minor, release.patch].join('.');
    const event = item.parse({
      ...activity,
      version,
      id: crypto.randomUUID(),
      at: Date.now(),
    });
    queue(here, row => append(row, event));
    let current = event;
    return patch => {
      try {
        if (!here.valid()) return;
        const next = item.parse({ ...current, ...patch });
        current = next;
        queue(here, history => {
          // A late completion can update an existing row only. Cleared,
          // evicted or expired entries cannot come back.
          const index = history.items.findIndex(row => row.id === event.id);
          if (index < 0) return;
          history.items[index] = next;
          history.revision = crypto.randomUUID();
        });
      } catch {
        here.health.missed = true;
      }
    };
  } catch {
    if (target) target.health.missed = true;
    return skip;
  }
}

// Notify other windows to refresh. Never publish account, extension, event or
// even revision identifiers into a cross-window message.
function channel() {
  try {
    return new BroadcastChannel('affine:extension-history-cleared');
  } catch {
    return;
  }
}

export function accessHistory(host: Host, entry: Entry) {
  const target = place(host, entry);
  return {
    valid: target.valid,
    async read(signal?: AbortSignal) {
      const row = await update(target, history => history, signal);
      return { ...row, incomplete: target.health.missed };
    },
    async clear(expected: string | null, signal?: AbortSignal) {
      const cleared = await update(
        target,
        history => {
          if (history.revision !== expected) return false;
          history.items = [];
          history.revision = crypto.randomUUID();
          return true;
        },
        signal
      );
      if (cleared) {
        target.health.missed = false;
        target.health.cleared.emit();
        const bus = channel();
        try {
          bus?.postMessage(null);
        } catch {
          // Other windows can still refresh manually.
        } finally {
          bus?.close();
        }
      }
      return cleared;
    },
    onClear(refresh: () => void) {
      const stop = target.health.cleared.subscribe(refresh);
      const bus = channel();
      if (bus) bus.onmessage = refresh;
      return () => {
        stop();
        bus?.close();
      };
    },
  };
}
