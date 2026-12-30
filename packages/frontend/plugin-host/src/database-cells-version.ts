import * as Y from 'yjs';

import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import type { Disposable, Lifetime } from './lifetime';
import type { Workspace, WorkspaceBinding } from './workspace';

export type CellPermissions = Pick<
  DataContext,
  'check' | 'lifetime' | 'watchGrants'
> & {
  session: AbortSignal;
  events?: {
    binding: WorkspaceBinding;
    workspace: Workspace;
    docId: string;
    plugin: string;
    scope: (cleanup: () => void, kind: string) => Disposable;
  };
};

const issued = new WeakMap<Lifetime, Map<string, string>>();
function tickets({ lifetime, session, watchGrants }: CellPermissions) {
  lifetime.assertActive();
  if (session.aborted) throw new PluginError('closed', 'Workspace changed');
  const current = issued.get(lifetime);
  if (current) return current;
  const tokens = new Map<string, string>();
  const stop = watchGrants?.(() => tokens.clear());
  issued.set(lifetime, tokens);
  AbortSignal.any([lifetime.signal, session]).addEventListener(
    'abort',
    () => {
      issued.delete(lifetime);
      stop?.();
    },
    { once: true }
  );
  return tokens;
}

type Blocks = Y.Map<Y.Map<unknown>>;
type Node = { readonly parent: Node | null; readonly _item: Y.Item | null };
const observed = new WeakSet<Blocks>();
const delivered = new WeakSet<Y.Transaction>();
const revisions = new WeakMap<object, number>();
const identities = new WeakMap<object, number>();
let sequence = 0;
function numberOf(item: object | undefined, numbers = identities) {
  if (!item) return 0;
  let id = numbers.get(item);
  if (!id) {
    id = ++sequence;
    numbers.set(item, id);
  }
  return id;
}

// Like the block index, this observer belongs to the document. No plugin,
// addresses or values are retained. The cell and column are independent
// revision units: writing a sibling cell must not invalidate an edit.
function observe(blocks: Blocks) {
  if (observed.has(blocks)) return;
  observed.add(blocks);
  blocks.observeDeep((events, transaction) => {
    delivered.add(transaction);
    for (const { target } of events) {
      for (
        let node: Node | null = target;
        node && node !== blocks;
        node = node.parent
      ) {
        if (revisions.has(node)) revisions.set(node, ++sequence);
      }
    }
  });
}

function affects(change: Y.Transaction, blocks: Blocks, watched: Set<Node>) {
  // Yjs records only the old parent when a new shared type is integrated.
  // Further writes to that child need not appear in transaction.changed.
  for (const node of watched) {
    const id = node._item?.id;
    if (id && id.clock >= (change.beforeState.get(id.client) ?? 0)) return true;
  }
  for (const type of change.changed.keys()) {
    for (
      let node: Node | null = type;
      node && node !== blocks;
      node = node.parent
    ) {
      if (watched.has(node)) return true;
    }
  }
  return false;
}

// A write inside a Yjs listener queues its observer callbacks until the
// outer transaction finishes. Inspect those still in the queue, as well as
// the active transaction, before trusting a revision from observeDeep.
function pending(blocks: Blocks, watched: Set<Node>) {
  const doc = blocks.doc;
  if (!doc) return '';
  const queue = doc._transactionCleanups;
  for (let index = queue.length - 1; index >= 0; index--) {
    const change = queue[index];
    if (delivered.has(change)) break;
    if (!affects(change, blocks, watched)) continue;
    if (change !== doc._transaction) return numberOf(change);
    let removed = 0;
    for (const ranges of change.deleteSet.clients.values())
      for (const item of ranges) removed += item.len;
    return [numberOf(change), Y.getState(doc.store, doc.clientID), removed];
  }
  return '';
}

export function cellVersion(
  permissions: CellPermissions,
  blocks: Blocks,
  database: Y.Map<unknown>,
  row: Y.Map<unknown>,
  columnId: string,
  column: Y.Map<unknown> | undefined,
  value: Y.Text | Y.Map<unknown> | undefined,
  slot: object | undefined
) {
  const cache = tickets(permissions);
  observe(blocks);
  const watched = new Set<Node>();
  if (column) watched.add(column);
  if (value) watched.add(value);
  const key = JSON.stringify([
    numberOf(database),
    numberOf(row),
    columnId,
    numberOf(slot),
    numberOf(value instanceof Y.Map ? value._map.get('value') : undefined),
    numberOf(column, revisions),
    numberOf(value, revisions),
    pending(blocks, watched),
  ]);
  let token = cache.get(key);
  if (token) cache.delete(key);
  else {
    if (cache.size >= 128) {
      const oldest = cache.keys().next().value;
      if (oldest) cache.delete(oldest);
    }
    token = crypto.randomUUID();
  }
  cache.set(key, token);
  return token;
}
