import * as Y from 'yjs';

import { blockAPI } from './blocks';
import { imageSnapshot } from './canvas';
import type { Contributions } from './contributions';
import { type Delivery, watchDelivery } from './delivery';
import { PluginError } from './errors';
import { copy, type Json } from './json';
import {
  assertSynchronous,
  type Disposable,
  invoke,
  type Lifetime,
} from './lifetime';
import { presence } from './presence';
import { snapshot } from './read-blocks';
import { assertReadable } from './read-permission';
import { joinedRoot, recordMaps, recordsForWriting } from './records';
import type { Change, DocState, WorkspaceBinding } from './workspace';

export type DataContext = {
  binding: WorkspaceBinding;
  id: string;
  lifetime: Lifetime;
  check: (capability?: string) => void;
  /** The manifest requests workspace.write. */
  writer: boolean;
  contributions?: Contributions;
  /** Proves to other APIs that a handle came from this plugin and may write. */
  authorizations: WeakMap<object, (doc: Y.Doc, transaction: boolean) => void>;
  /** The documents this plugin has opened, with a check that it may write. */
  writers: WeakMap<Y.Doc, () => void>;
};

type Bound = NonNullable<ReturnType<WorkspaceBinding['bindDocument']>>;

// One loaded document. The caller has already waited for its content.
export function documentHandle(
  {
    binding,
    id,
    lifetime,
    check,
    writer,
    contributions,
    authorizations,
    writers,
  }: DataContext,
  docId: string,
  { workspace, document, validate, isOpen }: Bound,
  canWrite: (() => boolean) | undefined,
  onDidChange: (callback: (event: Change) => void) => Disposable
) {
  const doc = document.spaceDoc;
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  let writing = false;
  // Rights can change without notice. This use still gets the last answer.
  const refresh = () => binding.access?.refresh(docId);
  const permitted = () => {
    if (!canWrite) {
      return true;
    }
    refresh();
    return canWrite();
  };
  const writable = () =>
    writer &&
    !workspace.openOptions?.isSharedMode &&
    !(
      binding.activeDocId === docId &&
      (binding.readOnly || binding.editor?.(doc)?.store.readonly)
    ) &&
    permitted();
  const guard = (write = false) => {
    validate();
    refresh();
    assertReadable(binding, workspace, docId);
    if (!write) {
      return;
    }
    check('workspace.write');
    if (!writing) {
      throw new PluginError('invalid', 'Use DocHandle.transact');
    }
    if (!writable()) {
      throw new PluginError('read_only', 'Read-only document');
    }
  };
  const scoped = (
    cleanup: () => void,
    blockId?: string,
    activeOnly = false,
    kind = activeOnly ? 'presence' : 'event:doc'
  ) => {
    const owner = activeOnly && binding.editor?.(doc)?.store;
    const stale = () => {
      if (
        !isOpen() ||
        (blockId !== undefined && !blocks.has(blockId)) ||
        (activeOnly &&
          (binding.activeDocId !== docId ||
            binding.editor?.(doc)?.store !== owner ||
            !writable()))
      ) {
        token.dispose();
      }
    };
    const changes = binding.changes.subscribe(stale);
    const close = binding.closed.subscribe(() => token.dispose());
    const active = activeOnly && binding.activeChanged.subscribe(stale);
    const view = activeOnly && binding.viewChanged.subscribe(stale);
    const token = lifetime.add(() => {
      changes();
      close();
      if (active) {
        active();
      }
      if (view) {
        view();
      }
      cleanup();
    }, kind);
    stale();
    return token;
  };
  const handle = {
    id: docId,
    get canWrite() {
      validate();
      return writable();
    },
    onDidChangeWritable(callback: (writable: boolean) => void) {
      validate();
      const kind = 'event:doc.writable';
      const notify = lifetime.timed(kind, callback);
      let last = writable();
      let queued = false;
      // Several of these can fire for one change, some before the binding is
      // consistent again. Compare once, when the host is done.
      const compare = () => {
        if (queued) {
          return;
        }
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (lifetime.disposed || !isOpen()) {
            return;
          }
          const next = writable();
          if (active && next !== last) {
            last = next;
            invoke(() => notify(next), 'Write access listener failed');
          }
        });
      };
      let active = true;
      const stops = [
        binding.accessChanged.subscribe(compare),
        binding.activeChanged.subscribe(compare),
        binding.viewChanged.subscribe(compare),
      ];
      const unwatch = writer ? binding.access?.watch(docId) : undefined;
      return scoped(
        () => {
          active = false;
          stops.forEach(stop => stop());
          unwatch?.();
        },
        undefined,
        false,
        kind
      );
    },
    ...blockAPI(blocks, guard, () => binding.editor?.(doc), contributions),
    presence: presence(
      id,
      (blockId, write) => {
        guard();
        const editor = binding.editor?.(doc);
        if (!editor || binding.activeDocId !== docId || !blocks.has(blockId)) {
          throw new PluginError(
            blocks.has(blockId) ? 'unavailable' : 'not_found',
            'Open the document to use presence'
          );
        }
        if (write && !writable()) {
          throw new PluginError('read_only', 'Read-only document');
        }
        return editor.store;
      },
      scoped
    ),
    blocks() {
      guard();
      return [...blocks].map(([key, block]) => snapshot(key, block));
    },
    block(key: string) {
      guard();
      const block = blocks.get(key);
      return block && snapshot(key, block);
    },
    image(key: string) {
      guard();
      return imageSnapshot(blocks.get(key));
    },
    watchDelivery(callback: (state: Delivery) => void) {
      guard();
      const engine = workspace.engine.doc;
      if (!engine.waitForSynced) {
        throw new PluginError(
          'unavailable',
          'Document sync barrier unavailable'
        );
      }
      return watchDelivery(
        doc,
        id,
        engine.waitForSynced.bind(engine, docId),
        lifetime.timed('event:doc.delivery', callback),
        cleanup => scoped(cleanup, undefined, false, 'event:doc.delivery')
      );
    },
    watchSync(callback: (state: DocState) => void) {
      guard();
      const states = workspace.engine.doc.docState$?.(docId);
      if (!states) {
        throw new PluginError(
          'unavailable',
          'Document sync status unavailable'
        );
      }
      const kind = 'event:doc.sync';
      const notify = lifetime.timed(kind, callback);
      const sub = states.subscribe(state => {
        if (!lifetime.disposed && isOpen()) {
          invoke(() => notify(copy(state)), 'Document sync listener failed');
        }
      });
      return scoped(() => sub.unsubscribe(), undefined, false, kind);
    },
    watchRecords(
      blockId: string,
      callback: (event: {
        keys: string[];
        local: boolean;
        reset: boolean;
      }) => void
    ) {
      guard();
      if (!blocks.has(blockId)) {
        throw new PluginError('not_found', 'Unknown block');
      }
      const namespace = `ext:${id}`;
      const records = doc.getMap<Json>(`${namespace}:${blockId}`);
      const nested = doc.getMap<Y.Map<Json>>(namespace);
      const joined = doc.getMap<Y.Map<Y.Map<Json>>>(joinedRoot);
      const kind = 'event:doc.records';
      const notify = lifetime.timed(kind, callback);
      const emit = (keys: string[], local: boolean, reset: boolean) => {
        if (isOpen() && !lifetime.disposed && blocks.has(blockId)) {
          invoke(
            () => notify({ keys, local, reset }),
            'Record listener failed'
          );
        }
      };
      const changed = (event: Y.YMapEvent<Json>) => {
        // These records hide all others, see `joinedRoot`.
        const reset = !!joined.get(blockId)?.has(namespace);
        const { local } = event.transaction;
        emit(reset ? [] : [...event.keysChanged], local, reset);
      };
      const joinedChanged: Parameters<typeof joined.observeDeep>[0] = (
        events,
        transaction
      ) => {
        const keys = new Set<string>();
        let reset = false;
        for (const { path, changes } of events) {
          const [block = blockId, plugin = namespace] = path;
          if (block !== blockId || plugin !== namespace) {
            continue;
          }
          if (path.length === 2) {
            changes.keys.forEach((_, key) => keys.add(key));
          } else {
            reset ||= changes.keys.has(path.length ? namespace : blockId);
          }
        }
        if (reset || keys.size) {
          emit(reset ? [] : [...keys], transaction.local, reset);
        }
      };
      const restored: Parameters<typeof nested.observeDeep>[0] = (
        events,
        transaction
      ) => {
        if (
          events.some(event =>
            event.target === nested
              ? event.changes.keys.has(blockId)
              : event.path[0] === blockId
          )
        ) {
          emit([], transaction.local, true);
        }
      };
      records.observe(changed);
      nested.observeDeep(restored);
      joined.observeDeep(joinedChanged);
      return scoped(
        () => {
          records.unobserve(changed);
          nested.unobserveDeep(restored);
          joined.unobserveDeep(joinedChanged);
        },
        blockId,
        false,
        kind
      );
    },
    onDidChange(callback: (event: Change) => void) {
      guard();
      const subscription = onDidChange(event => {
        if (event.docId !== docId) {
          return;
        }
        if (!isOpen()) {
          subscription.dispose();
          return;
        }
        return callback(event);
      });
      return subscription;
    },
    transact(fn: () => unknown) {
      guard();
      check('workspace.write');
      if (!writable()) {
        throw new PluginError('read_only', 'Read-only document');
      }
      if (writing) {
        throw new PluginError('invalid', 'Nested transaction');
      }
      binding.transact(doc, id, () => {
        writing = true;
        try {
          assertSynchronous(fn(), 'Transactions');
        } finally {
          writing = false;
        }
      });
    },
    setText(blockId: string, text: string) {
      guard(true);
      if (typeof text !== 'string') {
        throw new PluginError('invalid', 'Expected text');
      }
      const content = blocks.get(blockId)?.get('prop:text');
      if (!(content instanceof Y.Text)) {
        throw new PluginError('invalid', 'Block has no text');
      }
      content.delete(0, content.length);
      content.insert(0, text);
    },
    records(blockId: string) {
      guard();
      const namespace = `ext:${id}`;
      const maps = () => {
        guard();
        return recordMaps(doc, namespace, blockId) as Y.Map<Json>[];
      };
      return {
        keys: () => [...new Set(maps().flatMap(map => [...map.keys()]))],
        get: (key: string) =>
          copy(
            maps()
              .reverse()
              .find(map => map.has(key))
              ?.get(key)
          ),
        entries: () =>
          copy(Object.fromEntries(maps().flatMap(map => [...map]))),
        set(key: string, value: Json) {
          guard(true);
          if (!blocks.has(blockId)) {
            throw new PluginError('not_found', 'Unknown block');
          }
          const saved = copy(value);
          recordsForWriting(doc, namespace, blockId).set(key, saved);
        },
        delete(key: string) {
          guard(true);
          const saved = maps();
          if (saved.some(map => map.has(key))) {
            recordsForWriting(doc, namespace, blockId);
            saved.forEach(map => map.delete(key));
          }
        },
      };
    },
  };
  writers.set(doc, () => {
    guard();
    check('workspace.write');
    if (!writable()) {
      throw new PluginError('read_only', 'Read-only document');
    }
  });
  authorizations.set(handle, (source, transaction) => {
    guard(transaction);
    if (source !== doc || !writable()) {
      throw new PluginError(
        source === doc ? 'read_only' : 'invalid',
        'Missing document write permission'
      );
    }
  });
  return handle;
}
