import * as Y from 'yjs';

import { blockAPI } from './blocks';
import { canvasAPI, imageSnapshot } from './canvas';
import type { Contributions } from './contributions';
import { type Delivery, watchDelivery } from './delivery';
import { copy, type Json } from './json';
import {
  assertSynchronous,
  invoke,
  type Lifetime,
  type Signal,
} from './lifetime';
import { presence } from './presence';
import { readBlocks, snapshot } from './read-blocks';
import { canReadDocument } from './read-permission';
import { scanner } from './scan';
import type {
  Change,
  DocState,
  WorkspaceBinding,
  WorkspaceInfo,
} from './workspace';
import { workspaceStorage } from './workspace-storage';

export function dataAPI(
  binding: WorkspaceBinding,
  id: string,
  lifetime: Lifetime,
  check: (cap?: string) => void,
  writer: boolean,
  contributions?: Contributions
) {
  const authorizations = new WeakMap<
    object,
    (doc: Y.Doc, transaction: boolean) => void
  >();
  function subscribe<T>(events: Signal<T>, callback: (value: T) => void) {
    check();
    return lifetime.add(events.subscribe(value => callback(copy(value))));
  }
  const workspaces = {
    get current() {
      check();
      return binding.current;
    },
    list: () => {
      check();
      return (
        binding.listWorkspaces?.() ?? (binding.current ? [binding.current] : [])
      );
    },
    onDidOpen: (callback: (ws: WorkspaceInfo) => void) =>
      subscribe(binding.opened, callback),
    onDidClose: (callback: (ws: WorkspaceInfo) => void) =>
      subscribe(binding.closed, callback),
  };
  const docs = {
    scan: scanner(binding, lifetime),
    canRead(ws: WorkspaceInfo, id: string, options?: { signal?: AbortSignal }) {
      check();
      return canReadDocument(binding, lifetime, ws, id, options?.signal);
    },
    title(ws: WorkspaceInfo, id: string) {
      check();
      const { docCollection } = binding.require(ws);
      return binding.hasDocument(id)
        ? docCollection.meta?.getDocMeta(id)?.title
        : undefined;
    },
    onDidChangeActive: (callback: (ws?: WorkspaceInfo) => void) =>
      subscribe(binding.activeChanged, callback),
    current: async () => {
      check();
      const ws = binding.current;
      if (!ws?.activeDocId || !binding.hasDocument(ws.activeDocId)) {
        return;
      }
      const handle = await docs.get(ws, ws.activeDocId);
      return binding.activeDocId === ws.activeDocId ? handle : undefined;
    },
    open(ws: WorkspaceInfo, id: string, blockId?: string) {
      check();
      binding.require(ws);
      if (!binding.hasDocument(id)) {
        throw new Error('Document no longer available');
      }
      if (!binding.openDoc) {
        throw new Error('Navigation unavailable');
      }
      binding.openDoc(id, blockId);
    },
    list: (ws: WorkspaceInfo) => {
      check();
      return [...binding.require(ws).docCollection.docs.keys()].filter(id =>
        binding.hasDocument(id)
      );
    },

    readBlocks(
      ws: WorkspaceInfo,
      docId: string,
      ids?: string[],
      options?: { textRuns?: boolean }
    ) {
      return readBlocks(
        binding,
        lifetime,
        ws,
        docId,
        ids,
        options?.textRuns === true
      );
    },
    onDidChange: (ws: WorkspaceInfo, callback: (event: Change) => void) => {
      check();
      const bound = binding.require(ws);
      const off = binding.changes.subscribe(event => {
        if (binding.workspace === bound) {
          return callback(copy(event));
        }
      });
      const close = binding.closed.subscribe(() => subscription.dispose());
      const subscription = lifetime.add(() => {
        off();
        close();
      });
      return subscription;
    },
    async get(ws: WorkspaceInfo, docId: string) {
      const bound = binding.bindDocument(ws, docId, lifetime);
      if (!bound) {
        throw new Error(`Unknown document ${docId}`);
      }
      const { workspace, document, validate, isOpen, waitForLoad } = bound;
      if (!document.loaded) {
        document.load();
      }
      await waitForLoad();
      validate();
      const canWrite = writer
        ? await binding.docPermission?.(workspace, docId)
        : undefined;
      validate();

      const doc = document.spaceDoc;
      const blocks = doc.getMap<Y.Map<unknown>>('blocks');
      let writing = false;
      const writable = () =>
        writer &&
        !workspace.openOptions?.isSharedMode &&
        !(
          binding.activeDocId === docId &&
          (binding.readOnly || binding.editor?.(doc)?.store.readonly)
        ) &&
        (!canWrite || canWrite());
      const guard = (write = false) => {
        validate();
        if (!write) {
          return;
        }
        check('workspace.write');
        if (!writing) {
          throw new Error('Use DocHandle.transact');
        }
        if (!writable()) {
          throw new Error('Read-only document');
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
          guard();
          return writable();
        },
        ...blockAPI(blocks, guard, () => binding.editor?.(doc), contributions),
        presence: presence(
          id,
          (blockId, write) => {
            guard();
            const editor = binding.editor?.(doc);
            if (
              !editor ||
              binding.activeDocId !== docId ||
              !blocks.has(blockId)
            ) {
              throw new Error('Open the document to use presence');
            }
            if (write && !writable()) {
              throw new Error('Read-only document');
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
            throw new Error('Document sync barrier unavailable');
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
            throw new Error('Document sync status unavailable');
          }
          const sub = states.subscribe(state => {
            if (!lifetime.disposed && isOpen()) {
              invoke(
                () => callback(copy(state)),
                'Document sync listener failed'
              );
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
            throw new Error('Unknown block');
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
          const subscription = docs.onDidChange(ws, event => {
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
            throw new Error('Read-only document');
          }
          if (writing) {
            throw new Error('Nested transaction');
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
            throw new Error('Expected text');
          }
          const content = blocks.get(blockId)?.get('prop:text');
          if (!(content instanceof Y.Text)) {
            throw new Error('Block has no text');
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
              return copy(
                current?.has(key) ? current.get(key) : saved()?.get(key)
              );
            },
            entries: () =>
              copy({
                ...Object.fromEntries(saved() ?? []),
                ...Object.fromEntries(read() ?? []),
              }),
            set(key: string, value: Json) {
              guard(true);
              if (!blocks.has(blockId)) {
                throw new Error('Unknown block');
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
      authorizations.set(handle, (source, transaction) => {
        guard(transaction);
        if (source !== doc || !writable()) {
          throw new Error('Missing document write permission');
        }
      });
      return handle;
    },
  };

  return {
    docs,
    canvas: canvasAPI(
      binding,
      lifetime,
      (handle, doc, transaction) => {
        const authorize = authorizations.get(handle);
        if (!authorize) {
          throw new Error('Expected a document from this plugin');
        }
        authorize(doc, transaction);
      },
      check
    ),
    workspaces,
    storage: workspaceStorage(binding, id, lifetime, check),
  };
}
