import type { EditorHost } from '@blocksuite/affine/std';
import type * as Y from 'yjs';

import type { blockAPI } from './blocks';
import { PluginError } from './errors';
import { Lifetime, Signal } from './lifetime';
import { observe } from './observe';

export type WorkspaceInfo = { id: string; activeDocId?: string };
export type DocState = {
  ready: boolean;
  loaded: boolean;
  updating: boolean;
  synced: boolean;
  syncing: boolean;
  syncRetrying: boolean;
  syncErrorMessage: string | null;
};
export type BlobState = {
  confirmed?: boolean;
  needUpload: boolean;
  needDownload: boolean;
  downloading: boolean;
  uploading: boolean;
  overSize: boolean;
  errorMessage?: string | null;
  retryAt?: number;
};

export type Change = {
  docId: string;
  added: string[];
  changed: string[];
  removed: string[];
  origin?: string;
};

type WorkspaceDocument = { spaceDoc: Y.Doc; load(): unknown; loaded: boolean };

export type Workspace = {
  id: string;
  flavour?: string;
  openOptions?: { isSharedMode?: boolean };
  rootYDoc: Y.Doc;
  docCollection: {
    meta?: {
      getDocMeta(id: string): { title?: string; trash?: boolean } | undefined;
    };
    docs: Map<string, WorkspaceDocument>;
    slots: {
      docListUpdated: { subscribe(cb: () => void): { unsubscribe(): void } };
    };
  };
  engine: {
    doc: {
      docState$?(id: string): {
        subscribe(next: (state: DocState) => void): { unsubscribe(): void };
      };
      waitForDocLoaded(id: string, signal?: AbortSignal): Promise<void>;
      waitForSynced?(id: string, signal?: AbortSignal): Promise<void>;
      storage: {
        getDoc(id: string): Promise<{ bin: Uint8Array } | null>;
        subscribeDocUpdate(cb: (event: { docId: string }) => void): () => void;
        subscribeDocDelete?(cb: (id: string) => void): () => void;
      };
    };
    blob: {
      storage?: {
        list(): Promise<{ key: string; size: number; mime: string }[]>;
      };
      upload?(key: string, force?: boolean): Promise<boolean>;
      blobState$?(key: string): {
        subscribe(next: (state: BlobState) => void): { unsubscribe(): void };
      };
      get(
        id: string
      ): Promise<{ data: Uint8Array; mime: string } | null | undefined>;
      set(value: {
        key: string;
        data: Uint8Array;
        mime: string;
      }): Promise<unknown>;
    };
  };
};

/** Unknown means that the server has not answered, for example offline. */
export type Access = 'allowed' | 'denied' | 'unknown';

export class WorkspaceBinding {
  readonly viewChanged = new Signal<void>();
  view?: () =>
    | {
        mode: string;
        host?: EditorHost | null;
        watchHost(refresh: () => void): { unsubscribe(): void };
        switchMode(): void;
      }
    | undefined;
  editor?: (doc: Y.Doc) => ReturnType<Parameters<typeof blockAPI>[2]>;
  openDoc?: (docId: string, blockId?: string) => void;
  activeChanged = new Signal<WorkspaceInfo | undefined>();
  listWorkspaces?: () => WorkspaceInfo[];
  /** The last known rights may have changed. Compare them before acting. */
  readonly accessChanged = new Signal<void>();
  /** Rights to single notes, without waiting for the server. */
  access?: {
    /** The last answer. An old refusal is checked again in the background. */
    known(workspace: Workspace, id: string): { read: Access; write: Access };
    /**
     * Check a note, or the workspace itself, in the background, unless that was
     * done recently.
     */
    refresh(id?: string): void;
    /** Keep the answer current until the returned function is called. */
    watch(id: string): () => void;
  };
  private activeReadOnly = false;
  /** The editor of the active document does not accept changes. */
  get readOnly() {
    return this.activeReadOnly;
  }
  set readOnly(value: boolean) {
    if (this.activeReadOnly !== value) {
      this.activeReadOnly = value;
      this.accessChanged.emit();
    }
  }
  canWriteWorkspace = true;
  docPermission?: (workspace: Workspace, id: string) => Promise<() => boolean>;
  docReadPermission?: (workspace: Workspace, id: string) => Promise<boolean>;

  writable() {
    const workspace = this.require();
    // A role can change without notice. This use still gets the last answer.
    this.access?.refresh();
    if (workspace.openOptions?.isSharedMode || !this.canWriteWorkspace) {
      throw new PluginError('read_only', 'Read-only workspace');
    }
    return workspace;
  }

  private readonly histories = new WeakMap<Y.Doc, Map<Y.UndoManager, number>>();
  private readonly writing = new WeakSet<Y.Doc>();

  attach(doc: Y.Doc, history: Y.UndoManager) {
    const active = this.histories.get(doc) ?? new Map<Y.UndoManager, number>();
    active.set(history, (active.get(history) ?? 0) + 1);
    this.histories.set(doc, active);
    // Snapshot imports and remote updates can introduce new roots after mount.
    // Scope them before the undo manager inspects the next local transaction,
    // including the transaction that first writes (or deletes) their data.
    let scopedRoots = 0;
    // Yjs searches the whole undo scope on each addToScope. Re-adding all
    // previous block maps for every new record makes incremental edits cubic.
    const registered = new Set<string>();
    const scopeData = (transaction?: Y.Transaction) => {
      if (transaction?.local === false || scopedRoots === doc.share.size) {
        return;
      }
      for (const key of doc.share.keys()) {
        if (key.startsWith('ext:') && !registered.has(key)) {
          history.addToScope(doc.getMap(key));
          registered.add(key);
        }
      }
      scopedRoots = doc.share.size;
    };
    scopeData();
    doc.on('beforeObserverCalls', scopeData);
    return () => {
      doc.off('beforeObserverCalls', scopeData);
      const count = active.get(history) ?? 0;
      if (count <= 1) {
        active.delete(history);
      } else {
        active.set(history, count - 1);
      }
    };
  }

  transact(doc: Y.Doc, id: string, fn: () => void) {
    // Two handles may share one Y.Doc. A nested write would inherit the
    // outer plugin's origin and disturb its undo boundary.
    if (this.writing.has(doc)) {
      throw new PluginError('invalid', 'Nested transaction');
    }
    const histories = this.histories.get(doc);
    for (const history of histories?.keys() ?? []) {
      history.trackedOrigins.add(id);
      history.stopCapturing();
    }
    this.writing.add(doc);
    try {
      doc.transact(fn, id);
    } finally {
      this.writing.delete(doc);
      for (const history of histories?.keys() ?? []) {
        history.trackedOrigins.delete(id);
        history.stopCapturing();
      }
    }
  }

  opened = new Signal<WorkspaceInfo>();
  closed = new Signal<WorkspaceInfo>();
  selected = new Signal<WorkspaceInfo>();
  changes = new Signal<Change>();
  private lifetime = new Lifetime();
  get session() {
    return this.lifetime.signal;
  }
  private revision = 0;
  constructor() {
    this.changes.subscribe(({ docId }) => {
      const current = this.observed.get(docId);
      if (current) {
        current.revision = ++this.revision;
      }
    });
  }
  documentRevision(id: string) {
    return this.observed.get(id)?.revision;
  }
  private watchingStorage = false;
  // AFFiNE retains a document in the collection while it is in Trash.
  // Each visible lifetime has a distinct record, even on restore.
  private readonly observed = new Map<
    string,
    { document: WorkspaceDocument; off: () => void; revision: number }
  >();

  hasDocument(id: string) {
    return this.observed.has(id);
  }

  // Closed notes have no live Yjs updates. Subscribe lazily: the engine may
  // not be started when the workspace is first bound.
  watchStorage(workspace: Workspace) {
    if (this.watchingStorage) {
      return;
    }
    const storage = workspace.engine.doc.storage;
    const invalidate = (docId: string) => {
      if (this.workspace !== workspace) {
        return;
      }
      const doc = this.observed.get(docId)?.document;
      if (doc && !doc.loaded) {
        this.changes.emit({ docId, added: [], changed: [], removed: [] });
      }
    };
    this.lifetime.add(
      storage.subscribeDocUpdate(({ docId }) => invalidate(docId))
    );
    if (storage.subscribeDocDelete) {
      this.lifetime.add(storage.subscribeDocDelete(invalidate));
    }
    this.watchingStorage = true;
  }

  workspace?: Workspace;
  // Settings drafts belong to one open session, even if a workspace is
  // reopened with the same ID before React renders the next frame.
  workspaceRevision = 0;
  activeDocId?: string;

  get current() {
    return this.workspace
      ? { id: this.workspace.id, activeDocId: this.activeDocId }
      : undefined;
  }

  set(workspace?: Workspace, activeDocId?: string, readOnly = false) {
    // Apply the bound editor's permission before dispatching open/selection.
    // onDidOpen can synchronously reach a previously acquired handle.
    this.readOnly = readOnly;
    if (this.workspace !== workspace) {
      const previous = this.current;
      this.lifetime.dispose();
      this.watchingStorage = false;
      this.lifetime = new Lifetime();
      this.workspace = workspace;
      this.workspaceRevision++;
      // Cloud permission lookup is asynchronous. Close the write gate before
      // any onDidClose/onDidOpen subscriber can see the new workspace.
      this.canWriteWorkspace =
        !workspace?.openOptions?.isSharedMode &&
        (!workspace?.flavour || workspace.flavour === 'local');
      this.activeDocId = undefined;
      if (previous) {
        this.closed.emit(previous);
      }
      if (workspace) {
        this.observeDocuments(workspace.docCollection);
        this.activeDocId = activeDocId;
        this.opened.emit({ id: workspace.id, activeDocId });
        this.activeChanged.emit(this.current);
        if (activeDocId) {
          this.selected.emit({ id: workspace.id, activeDocId });
        }
        return;
      }
      this.activeChanged.emit(undefined);
    }
    if (workspace && activeDocId !== this.activeDocId) {
      this.activeDocId = activeDocId;
      this.activeChanged.emit(this.current);
      if (activeDocId) {
        this.selected.emit({ id: workspace.id, activeDocId });
      }
    }
  }

  private observeDocuments(collection: Workspace['docCollection']) {
    const { observed } = this;
    const refresh = (initial = false) => {
      // A replacement may reuse an ID. Invalidate the old handle even if
      // the collection never reports an intermediate deletion.
      const changed = new Set<string>();
      for (const [id, previous] of observed) {
        if (
          collection.docs.get(id) !== previous.document ||
          collection.meta?.getDocMeta(id)?.trash
        ) {
          previous.off();
          observed.delete(id);
          changed.add(id);
        }
      }
      for (const [id, document] of collection.docs) {
        if (!observed.has(id) && !collection.meta?.getDocMeta(id)?.trash) {
          observed.set(id, {
            document,
            revision: ++this.revision,
            off: observe(document.spaceDoc, id, this.changes.emit),
          });
          if (!initial) {
            changed.add(id);
          }
        }
      }
      for (const docId of changed) {
        this.changes.emit({ docId, added: [], changed: [], removed: [] });
      }
    };
    refresh(true);
    const subscription = collection.slots.docListUpdated.subscribe(() =>
      refresh()
    );
    this.lifetime.add(() => {
      subscription.unsubscribe();
      observed.forEach(({ off }) => off());
      observed.clear();
    });
  }

  bindDocument(ws: WorkspaceInfo, id: string, plugin: Lifetime) {
    plugin.assertActive();
    const workspace = this.require(ws);
    const record = this.observed.get(id);
    if (!record) {
      return;
    }
    const { document } = record;
    const session = this.lifetime.signal;
    const isOpen = () =>
      !session.aborted &&
      this.observed.get(id) === record &&
      workspace.docCollection.docs.get(id) === document;
    const validate = () => {
      plugin.assertActive();
      if (!isOpen()) {
        throw new PluginError('closed', 'Closed document');
      }
    };
    const waitForLoad = async (signal?: AbortSignal) => {
      validate();
      signal?.throwIfAborted();
      const removed = new AbortController();
      const off = this.changes.subscribe(event => {
        if (event.docId === id && !isOpen()) {
          removed.abort();
        }
      });
      try {
        const signals = [session, plugin.signal, removed.signal];
        if (signal) {
          signals.push(signal);
        }
        await workspace.engine.doc.waitForDocLoaded(
          id,
          AbortSignal.any(signals)
        );
      } finally {
        off();
      }
    };
    return { workspace, document, validate, isOpen, waitForLoad };
  }

  require(ws?: WorkspaceInfo) {
    if (!this.workspace || (ws && ws.id !== this.workspace.id)) {
      throw new PluginError('closed', 'Workspace unavailable');
    }
    return this.workspace;
  }
}
