import * as Y from 'yjs';

import { referencesOf } from './block-references';
import { blockAPI } from './blocks';
import { bindCanvasFiles } from './canvas-attachments';
import { documentCanvas, imageSnapshot } from './canvas-content';
import type { Contributions } from './contributions';
import type { DatabaseContext } from './database';
import {
  type Delivery,
  ownWrites,
  type SyncedOptions,
  watchDelivery,
  whenSynced,
} from './delivery';
import { PluginError } from './errors';
import { copy, type Json } from './json';
import {
  assertSynchronous,
  type Disposable,
  invoke,
  type Lifetime,
} from './lifetime';
import { causeOf, type Change, deliver } from './observe';
import { presence, type PresenceAccess, type PresenceEnd } from './presence';
import type { PresenceRole } from './presence-peers';
import { isReady, recordEntries, snapshot } from './read-blocks';
import { assertReadable, isDenied } from './read-permission';
import {
  hasOtherCard,
  joinedRoot,
  recordMaps,
  recordsForWriting,
  removedSuffix,
} from './records';
import {
  editText,
  type TextChange,
  textChanges,
  type TextReplacement,
  textRoot,
} from './shared-text';
import type { Watch } from './storage-writable';
import { updateText } from './text-diff';
import {
  runningWrite,
  type TransactOptions,
  wholeWrites,
} from './transactions';
import type { DocState, Workspace, WorkspaceBinding } from './workspace';
import { type WorkspaceFiles, workspaceFiles } from './workspace-files';

export type DataContext = {
  binding: WorkspaceBinding;
  id: string;
  lifetime: Lifetime;
  check: (capability?: string) => void;
  /** The manifest requests workspace.write, perhaps as optional. */
  writer: boolean;
  /** The plugin has workspace.write now. */
  mayWrite: () => boolean;
  /** A pending creation cannot outlive this approval. */
  writeGrant?: () => AbortSignal;
  /** Calls back after what the plugin may do has changed. */
  watchGrants?: Watch;
  contributions?: Contributions;
  /** Proves to other APIs that a handle came from this plugin and may write. */
  authorizations: WeakMap<object, (doc: Y.Doc, transaction: boolean) => void>;
  /** The documents this plugin has opened, with a check that it may write. */
  writers: WeakMap<Y.Doc, () => void>;
  /** File metadata belongs to the plugin and the current workspace session. */
  files: WorkspaceFiles;
};

export type Bound = NonNullable<ReturnType<WorkspaceBinding['bindDocument']>>;

// One account subscription per live private workspace, even with multiple
// listeners per block. An account switch ends them before the page reloads.
const accounts = new WeakMap<
  Workspace,
  { ends: Set<() => void>; stop: () => void }
>();
export function watchDocumentAccount(
  binding: WorkspaceBinding,
  workspace: Workspace,
  end: () => void
) {
  if (
    !workspace.flavour ||
    workspace.flavour === 'local' ||
    workspace.openOptions?.isSharedMode
  )
    return;
  let active = accounts.get(workspace);
  if (!active) {
    const ends = new Set<() => void>();
    let ended = false;
    let stop: () => void;
    try {
      const org = binding.organisation?.(workspace);
      if (!org?.people.me()?.id) return;
      stop = org.access.watchAccount(() => {
        ended = true;
        accounts.delete(workspace);
        for (const close of ends) close();
      });
    } catch (error) {
      end();
      throw error;
    }
    // A detached account can close synchronously while subscribing.
    if (ended) {
      stop();
      end();
      return;
    }
    active = { ends, stop };
    accounts.set(workspace, active);
  }
  active.ends.add(end);
  return () => {
    if (active.ends.delete(end) && !active.ends.size) {
      if (accounts.get(workspace) === active) accounts.delete(workspace);
      active.stop();
    }
  };
}

const publicState = (state: DocState) => ({
  ready: state.ready,
  loaded: state.loaded,
  updating: state.updating,
  synced: state.synced,
  syncing: state.syncing,
  syncRetrying: state.syncRetrying,
  syncErrorMessage: state.syncErrorMessage,
  localErrorMessage: state.localError?.message ?? null,
  removed: !!state.syncRemoved,
});

// One loaded document. The caller has already waited for its content.
export function documentHandle(
  {
    binding,
    id,
    lifetime,
    check,
    writer,
    mayWrite,
    watchGrants,
    contributions,
    authorizations,
    writers,
    files,
  }: DataContext,
  docId: string,
  { workspace, document, ...bound }: Bound,
  canWrite: (() => boolean) | undefined,
  release: () => void
) {
  const doc = document.spaceDoc;
  let disposed = false;
  const listeners = new Set<Disposable>();
  const isOpen = () => !disposed && bound.isOpen();
  const readable = () => isOpen() && !isDenied(binding, workspace, docId);
  const validate = () => {
    if (disposed) {
      throw new PluginError('closed', 'Disposed document handle');
    }
    bound.validate();
  };
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const references = referencesOf({ binding, files }, workspace, blocks);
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
    mayWrite() &&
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
  const scoped = (cleanup: () => void, kind = 'event:doc') => {
    const stale = () => {
      if (!isOpen()) {
        token.dispose();
      }
    };
    const changes = binding.changes.subscribe(stale);
    const close = binding.closed.subscribe(() => token.dispose());
    const token = lifetime.add(() => {
      listeners.delete(token);
      changes();
      close();
      cleanup();
    }, kind);
    listeners.add(token);
    stale();
    return token;
  };
  // A listener can outlive the editor that was watching this note's grants.
  const followContent = (cleanup: () => void, kind: string) => {
    const unwatch = binding.access?.watch(docId);
    let leave: (() => void) | undefined;
    const token = scoped(() => {
      leave?.();
      unwatch?.();
      cleanup();
    }, kind);
    if (listeners.has(token))
      leave = watchDocumentAccount(binding, workspace, token.dispose);
    return token;
  };
  // Collaborators belong to an editor on screen, in use or not. Each split
  // pane has one. Without such a list, only the editor in use counts.
  const editors = () => {
    if (binding.editors) {
      return binding.editors(doc);
    }
    const store = binding.editor?.(doc)?.store;
    return store && binding.activeDocId === docId ? [store] : [];
  };
  const onDatabaseChange: DatabaseContext['onDidChange'] = (
    callback,
    isAbout
  ) => {
    const kind = 'event:doc.database';
    const notify = lifetime.timed(kind, callback);
    const off = binding.changes.subscribe(event => {
      const { added, changed, removed } = event;
      if (
        event.docId === docId &&
        readable() &&
        isAbout([...added, ...changed, ...removed])
      ) {
        return notify(deliver(event, id));
      }
    });
    return followContent(off, kind);
  };
  const awarenessOf = (store: ReturnType<typeof editors>[number]) =>
    store.awarenessStore.awareness;
  /** Why someone with this role cannot publish, if so. */
  const refusal = (role: PresenceRole) => {
    if (workspace.openOptions?.isSharedMode) {
      return 'Published pages have no presence';
    }
    // A viewer tells others only that they look, which the server allows to
    // everyone who can read. The plugin needs the permission all the same.
    const allowed =
      role === 'viewer'
        ? mayWrite()
        : writable() && editors().some(store => !store.readonly);
    return allowed ? undefined : 'Read-only document';
  };
  const openPresence: PresenceAccess['open'] = (blockId, role) => {
    guard();
    if (role === 'viewer') {
      check('workspace.write');
    }
    if (!blocks.has(blockId)) {
      throw new PluginError('not_found', 'Unknown block');
    }
    const [store] = editors();
    if (!store) {
      throw new PluginError('unavailable', 'Open the document to use presence');
    }
    const refused = role && refusal(role);
    if (refused) {
      throw new PluginError('read_only', refused);
    }
    return awarenessOf(store);
  };
  const followPresence: PresenceAccess['follow'] = (
    blockId,
    awareness,
    role,
    ended
  ) => {
    const problem = (): PresenceEnd | undefined => {
      if (binding.workspace !== workspace) {
        return 'navigated';
      }
      if (!isOpen() || !blocks.has(blockId)) {
        return 'removed';
      }
      if (isDenied(binding, workspace, docId)) {
        return 'permission';
      }
      if (!editors().some(store => awarenessOf(store) === awareness)) {
        return 'navigated';
      }
      return role && refusal(role) ? 'permission' : undefined;
    };
    let reason: PresenceEnd = 'disposed';
    const check = () => {
      const found = problem();
      if (found) {
        end(found);
      }
    };
    const stops = [
      binding.changes.subscribe(check),
      binding.closed.subscribe(() => end('navigated')),
      binding.activeChanged.subscribe(check),
      binding.viewChanged.subscribe(check),
      binding.accessChanged.subscribe(check),
    ];
    const unwatch = binding.access?.watch(docId);
    let leave: (() => void) | undefined;
    const token = lifetime.add(() => {
      listeners.delete(token);
      stops.forEach(stop => stop());
      leave?.();
      unwatch?.();
      ended(reason);
    }, 'presence');
    listeners.add(token);
    function end(why: PresenceEnd) {
      reason = why;
      token.dispose();
    }
    leave = watchDocumentAccount(binding, workspace, () => end('permission'));
    check();
    return { check, end };
  };
  const handle = {
    id: docId,
    /**
     * End this handle and its listeners. A note that only plugins have loaded
     * is freed soon after its last handle.
     */
    dispose() {
      if (writing) {
        throw new PluginError('invalid', 'A transaction is running');
      }
      if (!disposed) {
        disposed = true;
        [...listeners].forEach(listener => listener.dispose());
        release();
      }
    },
    /** Whether this device has the content, so that a missing block is gone. */
    get ready() {
      guard();
      return isReady(workspace, docId, doc);
    },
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
      return scoped(() => {
        active = false;
        stops.forEach(stop => stop());
        unwatch?.();
      }, kind);
    },
    ...blockAPI(
      blocks,
      guard,
      () => binding.editor?.(doc) ?? binding.notes.editor(document),
      contributions,
      references,
      onDatabaseChange,
      {
        check,
        lifetime,
        watchGrants,
        session: binding.session,
        events: { docId, plugin: id, scope: scoped, binding, workspace },
      }
    ),
    canvas: documentCanvas({
      id,
      contributions,
      lifetime,
      guard: () => guard(),
      check,
      write: (target, transaction = true) => {
        if (target !== handle) {
          throw new PluginError('invalid', 'Expected this document');
        }
        guard(transaction);
        if (!writable()) {
          throw new PluginError('read_only', 'Read-only document');
        }
      },
      editor: () => binding.editor?.(doc) ?? binding.notes.editor(document),
      tools: () => binding.canvasTools,
      watch: stop => scoped(stop, 'event:doc.canvas'),
      onDidChangeEditor: fn =>
        binding.viewChanged.subscribe(() => {
          // Do not open a store for a note that is not on screen.
          if (binding.editor?.(doc)) {
            fn();
          }
        }),
    }),
    presence: presence(id, { open: openPresence, follow: followPresence }),
    blocks() {
      guard();
      return [...blocks].map(([key, block]) =>
        snapshot({ contributions, id }, key, block)
      );
    },
    block(key: string) {
      guard();
      const block = blocks.get(key);
      return block && snapshot({ contributions, id }, key, block);
    },
    image(key: string) {
      guard();
      return imageSnapshot(blocks.get(key));
    },
    watchDelivery(callback: (state: Delivery) => void) {
      guard();
      const kind = 'event:doc.delivery';
      return watchDelivery(
        workspace.engine.doc,
        docId,
        doc,
        ownWrites(doc, id),
        lifetime.timed(kind, callback),
        cleanup => scoped(cleanup, kind)
      );
    },
    async whenSynced(options: SyncedOptions = {}) {
      guard();
      await whenSynced(workspace.engine.doc, docId, options, cleanup =>
        scoped(cleanup, 'event:doc.delivery')
      );
    },
    watchSync(callback: (state: ReturnType<typeof publicState>) => void) {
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
          invoke(
            () => notify(publicState(state)),
            'Document sync listener failed'
          );
        }
      });
      return scoped(() => sub.unsubscribe(), kind);
    },
    watchRecords(
      blockId: string,
      callback: (event: {
        keys: string[];
        local: boolean;
        reset: boolean;
        source: Change['source'];
        self: boolean;
      }) => void
    ) {
      guard();
      if (!blocks.has(blockId)) {
        throw new PluginError('not_found', 'Unknown block');
      }
      const namespace = `ext:${id}`;
      const records = doc.getMap<Json>(`${namespace}:${blockId}`);
      const nested = doc.getMap<Y.Map<Json>>(namespace);
      const joined = doc.getMap<Y.Map<Json>>(joinedRoot(namespace, blockId));
      const kind = 'event:doc.records';
      const notify = lifetime.timed(kind, callback);
      let active = true;
      const emit = (
        keys: string[],
        transaction: Y.Transaction,
        reset: boolean
      ) => {
        if (active && !lifetime.disposed && readable() && blocks.has(blockId)) {
          const { source, origin } = causeOf(transaction);
          const { local } = transaction;
          const self = source === 'plugin' && origin === id;
          invoke(
            () => notify({ keys, local, reset, source, self }),
            'Record listener failed'
          );
        }
      };
      // Undo, Redo and other devices can bring a deleted block back. If the
      // deletion arrives along with it, the block is updated.
      const returned: Parameters<typeof blocks.observe>[0] = event => {
        const action = event.changes.keys.get(blockId)?.action;
        if (action === 'add' || action === 'update') {
          emit([], event.transaction, true);
        }
      };
      // Its records come back with it, and need no event of their own.
      const present = ({ beforeState, deleteSet }: Y.Transaction) => {
        const item = blocks._map.get(blockId);
        return (
          !!item &&
          !Y.isDeleted(deleteSet, item.id) &&
          item.id.clock < (beforeState.get(item.id.client) ?? 0)
        );
      };
      const changed = (event: Y.YMapEvent<Json>) => {
        if (present(event.transaction)) {
          // This can decide which of several cards the plugin sees.
          const reset = hasOtherCard(doc, namespace, blockId, records);
          emit(reset ? [] : [...event.keysChanged], event.transaction, reset);
        }
      };
      const joinedChanged: Parameters<typeof joined.observeDeep>[0] = (
        events,
        transaction
      ) => {
        if (!present(transaction)) {
          return;
        }
        const keys = new Set<string>();
        let reset = false;
        for (const { path, changes, target } of events) {
          // Written with the block's own card, which has an event of its own.
          if (
            !path.length &&
            [...changes.keys.keys()].every(key => key === removedSuffix)
          ) {
            reset ||= hasOtherCard(doc, namespace, blockId, records);
            continue;
          }
          reset ||=
            !path.length || hasOtherCard(doc, namespace, blockId, target);
          changes.keys.forEach((_, key) => keys.add(key));
        }
        if (reset || keys.size) {
          emit(reset ? [] : [...keys], transaction, reset);
        }
      };
      const restored: Parameters<typeof nested.observeDeep>[0] = (
        events,
        transaction
      ) => {
        if (
          present(transaction) &&
          events.some(event =>
            event.target === nested
              ? event.changes.keys.has(blockId)
              : event.path[0] === blockId
          )
        ) {
          emit([], transaction, true);
        }
      };
      blocks.observe(returned);
      records.observe(changed);
      nested.observeDeep(restored);
      joined.observeDeep(joinedChanged);
      return followContent(() => {
        active = false;
        blocks.unobserve(returned);
        records.unobserve(changed);
        nested.unobserveDeep(restored);
        joined.unobserveDeep(joinedChanged);
      }, kind);
    },
    onDidChange(callback: (event: ReturnType<typeof deliver>) => void) {
      guard();
      const kind = 'event:doc.change';
      const notify = lifetime.timed(kind, callback);
      const off = binding.changes.subscribe(event => {
        if (
          event.docId === docId &&
          (event.kind === 'content' ? readable() : isOpen())
        ) {
          return notify(deliver(event, id));
        }
      });
      return followContent(off, kind);
    },
    transact(fn: () => unknown, options?: TransactOptions) {
      guard();
      check('workspace.write');
      if (!writable()) {
        throw new PluginError('read_only', 'Read-only document');
      }
      if (writing) {
        throw new PluginError('invalid', 'Nested transaction');
      }
      let changed = false;
      const write = () => {
        writing = true;
        try {
          assertSynchronous(fn(), 'Transactions');
        } finally {
          writing = false;
        }
        runningWrite(doc)?.finish.push(result => {
          changed = result;
        });
      };
      try {
        binding.transact(doc, id, write, options);
      } catch (error) {
        // Its models can hold what was taken back.
        binding.notes.close(document);
        throw error;
      }
      if (changed) {
        binding.documents?.(workspace).touch(docId);
      }
    },
    ...wholeWrites(doc, {
      setText(blockId: string, text: string) {
        guard(true);
        if (typeof text !== 'string') {
          throw new PluginError('invalid', 'Expected text');
        }
        const block = blocks.get(blockId);
        if (block?.get('sys:flavour') === 'affine:callout') {
          throw new PluginError(
            'invalid',
            'Edit the paragraph inside the callout'
          );
        }
        const content = block?.get('prop:text');
        if (!(content instanceof Y.Text)) {
          throw new PluginError('invalid', 'Block has no text');
        }
        updateText(content, text);
      },
    }),
    sharedText(blockId: string, key: string) {
      guard();
      const name = textRoot(id, blockId, key);
      const text = () => doc.getText(name);
      const write = () => {
        guard(true);
        if (!blocks.has(blockId)) {
          throw new PluginError('not_found', 'Unknown block');
        }
        return text();
      };
      return wholeWrites(doc, {
        get value() {
          guard();
          // Reading a root that does not exist would create it.
          return doc.share.has(name) ? text().toString() : '';
        },
        edit(edits: TextReplacement[]) {
          editText(write(), edits);
        },
        set(value: string) {
          if (typeof value !== 'string') {
            throw new PluginError('invalid', 'Expected text');
          }
          updateText(write(), value);
        },
        onDidChange(
          callback: (event: {
            value: string;
            changes: TextChange[];
            local: boolean;
            source: Change['source'];
            self: boolean;
          }) => void
        ) {
          guard();
          const kind = 'event:doc.text';
          const notify = lifetime.timed(kind, callback);
          const target = text();
          // A preceding Yjs observer can close this listener during delivery.
          let active = true;
          const changed = (event: Y.YTextEvent) => {
            if (!active || lifetime.disposed || !readable()) return;
            const changes = textChanges(event);
            if (!changes.length) {
              return;
            }
            const { source, origin } = causeOf(event.transaction);
            const { local } = event.transaction;
            const self = source === 'plugin' && origin === id;
            const value = target.toString();
            invoke(
              () => notify({ value, changes, local, source, self }),
              'Text listener failed'
            );
          };
          target.observe(changed);
          return followContent(() => {
            active = false;
            target.unobserve(changed);
          }, kind);
        },
      });
    },
    records(blockId: string) {
      guard();
      const namespace = `ext:${id}`;
      const maps = () => {
        guard();
        return recordMaps(doc, namespace, blockId) as Y.Map<Json>[];
      };
      return wholeWrites(doc, {
        keys: () => [...new Set(maps().flatMap(map => [...map.keys()]))],
        get: (key: string) =>
          copy(
            maps()
              .reverse()
              .find(map => map.has(key))
              ?.get(key)
          ),
        entries: () => {
          guard();
          return recordEntries(doc, id, blockId);
        },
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
      });
    },
  };
  // For the plugin as a whole, also once this handle is disposed.
  writers.set(doc, () => {
    bound.validate();
    refresh();
    assertReadable(binding, workspace, docId);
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
  bindCanvasFiles(handle, key => {
    check('notes.read');
    check('storage');
    return workspaceFiles(files, binding.session).verified.get(key);
  });
  return handle;
}
