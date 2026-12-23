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
  const permitted = () => {
    if (!canWrite) {
      return true;
    }
    // A role can change without notice. This use still gets the last answer.
    binding.access?.refresh(docId);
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
    activeOnly = false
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
    });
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
            invoke(() => callback(next), 'Write access listener failed');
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
      return scoped(() => {
        active = false;
        stops.forEach(stop => stop());
        unwatch?.();
      });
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
        callback,
        scoped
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
      const sub = states.subscribe(state => {
        if (!lifetime.disposed && isOpen()) {
          invoke(() => callback(copy(state)), 'Document sync listener failed');
        }
      });
      return scoped(() => sub.unsubscribe());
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
      const records = doc.getMap<Json>(`ext:${id}:${blockId}`);
      const nested = doc.getMap<Y.Map<Json>>(`ext:${id}`);
      const emit = (keys: string[], local: boolean, reset: boolean) => {
        if (isOpen() && !lifetime.disposed && blocks.has(blockId)) {
          invoke(
            () => callback({ keys, local, reset }),
            'Record listener failed'
          );
        }
      };
      const changed = (event: Y.YMapEvent<Json>) =>
        emit([...event.keysChanged], event.transaction.local, false);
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
      return scoped(() => {
        records.unobserve(changed);
        nested.unobserveDeep(restored);
      }, blockId);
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
      const name = `ext:${id}:${blockId}`;
      // Snapshots may contain nested block data. Overlay it at read time;
      // new writes always use a named map, including the first offline edit.
      const namespace = `ext:${id}`;
      const saved = () => {
        guard();
        if (doc.share.has(namespace)) {
          const value = doc.getMap(namespace).get(blockId);
          if (value instanceof Y.Map) {
            return value as Y.Map<Json>;
          }
        }
        return;
      };
      const read = () => {
        guard();
        return doc.share.has(name) ? doc.getMap<Json>(name) : undefined;
      };
      return {
        keys() {
          const keys = new Set(read()?.keys());
          for (const key of saved()?.keys() ?? []) {
            keys.add(key);
          }
          return [...keys];
        },
        get(key: string) {
          const current = read();
          return copy(current?.has(key) ? current.get(key) : saved()?.get(key));
        },
        entries: () =>
          copy({
            ...Object.fromEntries(saved() ?? []),
            ...Object.fromEntries(read() ?? []),
          }),
        set(key: string, value: Json) {
          guard(true);
          if (!blocks.has(blockId)) {
            throw new PluginError('not_found', 'Unknown block');
          }
          doc.getMap<Json>(name).set(key, copy(value));
        },
        delete(key: string) {
          guard(true);
          read()?.delete(key);
          saved()?.delete(key);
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
