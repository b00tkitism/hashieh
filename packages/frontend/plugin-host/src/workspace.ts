import type { EditorHost } from '@blocksuite/affine/std';
import type { Store } from '@blocksuite/affine/store';
import type * as Y from 'yjs';

import type { ActiveEditor, BlockEditor } from './block-access';
import { ToolRegistry } from './canvas-tool';
import type { backlinkViewer } from './core-backlinks';
import type { CoreDocuments } from './core-documents';
import type { CoreOrganisation } from './core-organisation';
import type { UserData } from './core-user-data';
import { rememberWrites } from './delivery';
import type { DesktopBackupAdapter } from './desktop-backup-adapter';
import { ClosedNotes } from './doc-store';
import { PluginError } from './errors';
import type { ReadwiseAdapter } from './integrations-native';
import { Lifetime, Signal } from './lifetime';
import type { NativeCommandAdapter } from './native-command-adapter';
import type { PreviewAdapter } from './native-preview-adapter';
import {
  type Cause,
  causeOf,
  type Change,
  type ChangeKind,
  observe,
} from './observe';
import { OrphanCleanup, removeOrphans } from './orphans';
import { followHistory } from './records';
import type { SettingsPage } from './settings-navigation';
import { isTextRoot } from './shared-text';
import {
  attachHistory,
  followWrites,
  transact,
  type TransactOptions,
} from './transactions';
import type { LayoutAdapter } from './workbench-layout-types';
import type { WorkbenchAdapter } from './workbench-navigation';
import type { WorkspacePolicyGate } from './workspace-extension-policy';
import type {
  WorkspaceJump,
  WorkspaceLifecycleAdapter,
} from './workspace-lifecycle-adapter';

export type { Change } from './observe';

export type WorkspaceInfo = { id: string; activeDocId?: string };
export type KnownWorkspace = WorkspaceInfo & {
  flavour?: string;
  name?: string;
};
/** Where a note opens. A block or a mode only applies to that note. */
export type OpenTarget = {
  commentId?: string;
  blockId?: string;
  at?: 'active' | 'beside' | 'new-tab';
  mode?: 'page' | 'edgeless';
};
export type DocState = {
  ready: boolean;
  loaded: boolean;
  updating: boolean;
  synced: boolean;
  syncing: boolean;
  syncRetrying: boolean;
  syncErrorMessage: string | null;
  syncErrorName?: string | null;
  /** The server has no such document anymore, or access to it ended. */
  syncRemoved?: boolean;
  /** This device could not load or save the document, and tries again. */
  localError?: { name: string; message: string } | null;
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

/** Why the user cannot change the document on screen. */
export type ReadonlyReason =
  | 'permission'
  | 'user-mode'
  | 'mobile-editing-disabled'
  | 'shared'
  | 'trash';

export type WorkspaceDocument = {
  spaceDoc: Y.Doc;
  load(): unknown;
  loaded: boolean;
  /** Load without keeping the app from freeing the document, see DocImpl. */
  loadTemporarily?(): void;
  openTemporaryStore?(): BlockEditor;
  /** Free it, unless the app uses it. The next `spaceDoc` is another one. */
  unload?(): boolean;
};
type DocMeta = {
  title?: string;
  trash?: boolean;
  trashDate?: number;
  tags?: readonly string[];
  createDate?: number;
  updatedDate?: number;
};
type Listed = { document: WorkspaceDocument; trashed: boolean; label: string };

/** What this device has stored. */
export type LocalStorage = {
  /** The workspace opens first. Until this has, reading and listening fail. */
  connection?: { waitForConnected(): Promise<void> };
};

export type Workspace = {
  id: string;
  flavour?: string;
  openOptions?: { isSharedMode?: boolean };
  rootYDoc: Y.Doc;
  docCollection: {
    meta?: {
      name?: string;
      getDocMeta(id: string): DocMeta | undefined;
    };
    docs: Map<string, WorkspaceDocument>;
    /** The list comes from the engine and not from the root document. */
    usesWorkspaceState?: boolean;
    slots: {
      docListUpdated: { subscribe(cb: () => void): { unsubscribe(): void } };
    };
  };
  engine: {
    doc: {
      docState$?(id: string): {
        subscribe(next: (state: DocState) => void): { unsubscribe(): void };
      };
      workspaceState$?: {
        subscribe(next: (state: { ready: boolean } | null) => void): {
          unsubscribe(): void;
        };
      };
      /** This page is creating the note. The list has it before the server. */
      isCreatingDoc?(id: string): boolean;
      /** What this page has done with a loaded note, known at once. */
      localState?(id: string): {
        localError?: DocState['localError'];
        ready: boolean;
        loaded?: boolean;
        updating: boolean;
      };
      addPriority?(id: string, priority: number): () => void;
      waitForDocLoaded(id: string, signal?: AbortSignal): Promise<void>;
      waitForSynced?(
        id: string,
        signal?: AbortSignal,
        options?: { delivered?: boolean }
      ): Promise<void>;
      waitForUpdated?(id: string, signal?: AbortSignal): Promise<void>;
      storage: LocalStorage & {
        getDoc(
          id: string
        ): Promise<{ bin: Uint8Array; timestamp?: Date } | null>;
        /** Reaches the server and every open copy of the note. */
        pushDocUpdate(
          update: { docId: string; bin: Uint8Array },
          origin?: string
        ): Promise<unknown>;
        /** Reaches the server and every open copy of the note. */
        pushDocUpdate(
          update: { docId: string; bin: Uint8Array },
          origin?: string
        ): Promise<unknown>;
        /** When this device last stored something for a note. */
        getDocTimestamp?(id: string): Promise<{ timestamp: Date } | null>;
        getDocTimestamps?(): Promise<Record<string, Date>>;
        subscribeDocUpdate(
          cb: (event: { docId: string }, origin?: string) => void
        ): () => void;
        subscribeDocDelete?(cb: (id: string) => void): () => void;
      };
    };
    blob: {
      storage: LocalStorage & {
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

function listChange(
  previous: Listed | undefined,
  next: Listed | undefined
): ChangeKind | undefined {
  if (!next) {
    return 'deleted';
  }
  if (!previous) {
    return next.trashed ? undefined : 'created';
  }
  if (previous.trashed !== next.trashed) {
    return next.trashed ? 'trashed' : 'restored';
  }
  if (next.trashed) {
    return undefined;
  }
  if (previous.document !== next.document) {
    return 'replaced';
  }
  return previous.label === next.label ? undefined : 'metadata';
}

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
  editor?: (doc: Y.Doc) => ActiveEditor | undefined;
  /** Geometry and layout of the editor. They arrive with its code. */
  canvasTools?: ActiveEditor['canvas'];
  /** The tools of plugins in the toolbar of canvases. */
  readonly tools = new ToolRegistry();
  /** Every editor on screen that shows this note, the one in use first. */
  editors?: (doc: Y.Doc) => Store[];
  desktopBackups?: () => DesktopBackupAdapter;
  jumpWorkspace?: WorkspaceJump;
  workspaceLifecycle?: () => WorkspaceLifecycleAdapter;
  /** Install a separate native guard cache for a retained source workspace. */
  bindSourcePermissions?: (source: WorkspaceBinding) => void;
  workbench?: () => WorkbenchAdapter;
  nativeCommand?: () => NativeCommandAdapter;
  preview?: () => PreviewAdapter;
  paneLayout?: () => LayoutAdapter;
  readwise?: () => ReadwiseAdapter;
  openSettingsPage?: (page: SettingsPage, guard: () => void) => void;
  waitForNavigation?: (signal: AbortSignal) => Promise<void>;
  openDoc?: (docId: string, target?: OpenTarget) => void;
  openAttachment?: (
    docId: string,
    blockId: string,
    viewer: 'image' | 'pdf',
    check: () => void,
    signal: AbortSignal,
    authorize: () => Promise<void>
  ) => Promise<void>;
  uncoverAttachmentSource?: () => void;
  nativeFind?: () => Promise<(query: string) => void>;
  backlinkViewer?: () => Promise<typeof backlinkViewer>;
  /** The app's services for notes, tags and properties. */
  documents?: (workspace: Workspace) => CoreDocuments;
  /** The app's services for journals, folders, people and comments. */
  organisation?: (workspace: Workspace) => CoreOrganisation;
  /** What the app syncs for this account only. */
  userData?: (workspace: Workspace) => UserData;
  activeChanged = new Signal<WorkspaceInfo | undefined>();
  listWorkspaces?: () => KnownWorkspace[];
  /** A workspace was added, removed or renamed. */
  readonly workspacesChanged = new Signal<void>();
  /** The last known rights may have changed. Compare them before acting. */
  readonly accessChanged = new Signal<void>();
  /** Rights to single notes, without waiting for the server. */
  access?: {
    /** The last answer. An old refusal is checked again in the background. */
    known(workspace: Workspace, id: string): { read: Access; write: Access };
    /** Current cached copy right, for detecting changes during a fresh check. */
    copy?(workspace: Workspace, id: string): Access;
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
  /** Why that is so, if the app has said it. */
  readOnlyReason?: ReadonlyReason;
  canWriteWorkspace = true;
  /** The account is an owner or admin, who may remove what others rely on. */
  canManageWorkspace = true;
  docPermission?: (workspace: Workspace, id: string) => Promise<() => boolean>;
  docReadPermission?: (workspace: Workspace, id: string) => Promise<boolean>;
  /**
   * Whether the account may do this, such as Doc_Trash. Asks the server, and
   * gives undefined if there is no answer now nor from before.
   */
  permission?: (
    workspace: Workspace,
    action: string,
    id?: string,
    mode?: 'fresh'
  ) => Promise<boolean | undefined>;
  /**
   * Whether the account is an owner or admin right now. Undefined without an
   * answer from the server, whatever was known before.
   */
  managePermission?: (workspace: Workspace) => Promise<boolean | undefined>;

  writable() {
    const workspace = this.require();
    // A role can change without notice. This use still gets the last answer.
    this.access?.refresh();
    if (workspace.openOptions?.isSharedMode || !this.canWriteWorkspace) {
      throw new PluginError('read_only', 'Read-only workspace');
    }
    return workspace;
  }

  private observing = true;
  private readonly observers = new Set<{
    start: () => () => void;
    stop?: () => void;
  }>();

  /**
   * Call `start` while at least one plugin is on, and the function it returns
   * when none is left. Without plugins, notes must not cost anything extra.
   */
  whileObserving(start: () => () => void) {
    const observer = { start, stop: this.observing ? start() : undefined };
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
      observer.stop?.();
      observer.stop = undefined;
    };
  }

  setObserving(observing: boolean) {
    if (this.observing === observing) {
      return;
    }
    this.observing = observing;
    for (const observer of this.observers) {
      observer.stop?.();
      observer.stop = observing ? observer.start() : undefined;
    }
  }

  /** Let Undo in this editor cover plugin data and plugin writes. */
  attach(doc: Y.Doc, history: Y.UndoManager) {
    const detach = attachHistory(doc, history);
    const unfollow = followHistory(doc, history);
    const stop = this.whileObserving(() => followWrites(doc));
    return () => {
      stop();
      unfollow();
      detach();
    };
  }

  /** See `transact` in transactions.ts. */
  transact(doc: Y.Doc, id: string, fn: () => void, options?: TransactOptions) {
    // The app also applies AI edits that way, with or without plugins.
    const stop = this.observing ? undefined : followWrites(doc);
    rememberWrites(doc);
    try {
      transact(doc, id, fn, options);
    } finally {
      stop?.();
    }
  }

  private readonly authors = new Set<{
    ids: ReadonlySet<string>;
    plugin: string;
    kind?: ChangeKind;
  }>();

  /**
   * Name the plugin behind changes that the app's own services make to these
   * notes until the returned function is called. They do not say for whom they
   * work, so these changes would look like the user's. If that takes a while,
   * pass the `kind` of change: the user can edit the notes in the meantime.
   */
  attribute(docIds: Iterable<string>, plugin: string, kind?: ChangeKind) {
    const author = { ids: new Set(docIds), plugin, kind };
    this.authors.add(author);
    return () => {
      this.authors.delete(author);
    };
  }

  private readonly removals = new Map<
    string,
    { session: AbortSignal; pending?: Change }
  >();

  // A list update from storage or sync can arrive before the operation's
  // acknowledgement. Attribute only a confirmed deletion to the requester.
  trackRemoval(docId: string, plugin: string) {
    const current = this.removals.get(docId);
    if (current && !current.session.aborted) {
      throw new PluginError('busy', 'Deletion is still in progress');
    }
    const attempt: { session: AbortSignal; pending?: Change } = {
      session: this.session,
    };
    this.removals.set(docId, attempt);
    return (confirmed: boolean) => {
      if (this.removals.get(docId) !== attempt) return;
      this.removals.delete(docId);
      const event = attempt.pending;
      if (event && !attempt.session.aborted) {
        this.changes.emit(
          confirmed ? { ...event, source: 'plugin', origin: plugin } : event
        );
      }
    };
  }

  private readonly report = (change: Change) => {
    const attempt = this.removals.get(change.docId);
    if (
      change.kind === 'deleted' &&
      attempt &&
      !attempt.session.aborted &&
      !attempt.pending
    ) {
      attempt.pending = change;
      return;
    }
    // The last one, because a short call can run while a longer one waits.
    const origin = [...this.authors].findLast(
      ({ ids, kind }) =>
        ids.has(change.docId) && (!kind || kind === change.kind)
    )?.plugin;
    const own = change.source === 'user' || change.source === 'unknown';
    this.changes.emit(
      origin && own ? { ...change, source: 'plugin', origin } : change
    );
  };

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
    this.changes.subscribe(({ docId, kind }) => {
      const current = this.observed.get(docId);
      // The blocks are the same after a new title or tag.
      if (current && kind !== 'metadata') {
        current.revision = ++this.revision;
      }
    });
  }
  documentRevision(id: string) {
    return this.observed.get(id)?.revision;
  }
  // AFFiNE retains a document in the collection while it is in Trash.
  // Each visible lifetime has a distinct record, even on restore.
  private readonly observed = new Map<
    string,
    {
      document: WorkspaceDocument;
      off: () => void;
      revision: number;
      /** Follow the content of the document again after it was freed. */
      renew: () => void;
    }
  >();
  /** The notes that plugins work in without an editor. */
  readonly notes = new ClosedNotes(id => this.observed.get(id)?.renew());
  // Everything that ends when the workspace closes or the last plugin stops.
  private observation?: Lifetime;
  private storage: 'unused' | 'wanted' | 'watched' = 'unused';

  hasDocument(id: string) {
    if (this.observing) {
      return this.observed.has(id);
    }
    const collection = this.workspace?.docCollection;
    return (
      !!collection?.docs.has(id) && !collection.meta?.getDocMeta(id)?.trash
    );
  }

  /** Report a change to a whole document that its blocks do not show. */
  invalidate(
    docId: string,
    kind: ChangeKind,
    cause: Cause = { source: 'unknown' }
  ) {
    const none = { added: [], changed: [], removed: [] };
    this.report({ docId, ...none, kind, ...cause });
  }

  // Closed notes have no live Yjs updates. Subscribe on demand, and again
  // with the next change of the note list if the engine has not started yet.
  watchStorage(workspace: Workspace) {
    const { observation } = this;
    if (
      this.workspace !== workspace ||
      !observation ||
      this.storage === 'watched'
    ) {
      return;
    }
    this.storage = 'wanted';
    let storage: Workspace['engine']['doc']['storage'] | undefined;
    try {
      storage = workspace.engine.doc.storage;
    } catch {
      return;
    }
    if (!storage) {
      return;
    }
    const updated = (docId: string, origin?: unknown) => {
      const doc = this.observed.get(docId)?.document;
      if (doc && !doc.loaded) {
        // Another tab of this browser also writes here. Only updates from a
        // server name their peer.
        const remote = typeof origin === 'string' && origin.startsWith('sync:');
        this.invalidate(docId, 'content', {
          source: remote ? 'remote' : 'unknown',
        });
      }
    };
    const { connection } = storage;
    const listen = () => {
      if (observation.disposed) {
        return;
      }
      observation.add(
        storage.subscribeDocUpdate(({ docId }, origin) =>
          updated(docId, origin)
        )
      );
      if (storage.subscribeDocDelete) {
        observation.add(storage.subscribeDocDelete(id => updated(id)));
      }
    };
    this.storage = 'watched';
    if (!connection) {
      listen();
      return;
    }
    connection
      .waitForConnected()
      .then(listen)
      .catch(error => {
        if (!observation.disposed) {
          this.storage = 'wanted';
          console.error('Changes of closed notes are not followed', error);
        }
      });
  }

  private metadata: 'unused' | 'watched' = 'unused';

  /**
   * Titles and tags are in the note list. Properties and favorites are stored
   * apart, so they are only followed for a plugin that listens.
   */
  watchMetadata(workspace: Workspace) {
    const { observation } = this;
    if (
      this.workspace !== workspace ||
      !observation ||
      !this.documents ||
      this.metadata === 'watched'
    ) {
      return;
    }
    this.metadata = 'watched';
    observation.add(
      this.documents(workspace).watch((ids, cause) => {
        for (const id of ids) {
          if (this.hasDocument(id)) {
            this.invalidate(id, 'metadata', cause);
          }
        }
      })
    );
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

  /** The shell can switch tabs while a cloud policy lookup is in flight.
   * Keep the latest requested view independent of what a plugin can see. */
  policy?: WorkspacePolicyGate;
  readonly displayedChanged = new Signal<void>();
  private desired?: {
    workspace: Workspace;
    activeDocId?: string;
    readOnly: boolean;
    reason?: ReadonlyReason;
  };
  get displayedWorkspace() {
    return this.policy ? this.desired?.workspace : this.workspace;
  }
  get displayedDocId() {
    return this.policy ? this.desired?.activeDocId : this.activeDocId;
  }
  set(
    workspace?: Workspace,
    activeDocId?: string,
    readOnly = false,
    reason?: ReadonlyReason
  ) {
    if (!this.policy) {
      this.bind(workspace, activeDocId, readOnly, reason);
      return;
    }
    const view = workspace
      ? { workspace, activeDocId, readOnly, reason }
      : undefined;
    const previous = this.desired?.workspace;
    this.desired = view;
    this.policy.show(workspace, allowed => {
      if (view !== this.desired) return;
      if (allowed && view)
        this.bind(view.workspace, view.activeDocId, view.readOnly, view.reason);
      else this.bind();
    });
    if (previous !== workspace && view === this.desired)
      this.displayedChanged.emit();
  }

  private bind(
    workspace?: Workspace,
    activeDocId?: string,
    readOnly = false,
    reason?: ReadonlyReason
  ) {
    this.readOnlyReason = reason;
    // Apply the bound editor's permission before dispatching open/selection.
    // onDidOpen can synchronously reach a previously acquired handle.
    this.readOnly = readOnly;
    if (this.workspace !== workspace) {
      const previous = this.current;
      this.lifetime.dispose();
      this.lifetime = new Lifetime();
      this.workspace = workspace;
      this.workspaceRevision++;
      // Cloud permission lookup is asynchronous. Close the write gate before
      // any onDidClose/onDidOpen subscriber can see the new workspace.
      this.canWriteWorkspace = this.canManageWorkspace =
        !workspace?.openOptions?.isSharedMode &&
        (!workspace?.flavour || workspace.flavour === 'local');
      this.activeDocId = undefined;
      if (previous) {
        this.closed.emit(previous);
      }
      if (workspace) {
        this.lifetime.add(
          this.whileObserving(() => this.observeWorkspace(workspace))
        );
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

  private observeWorkspace(workspace: Workspace) {
    const { observed } = this;
    const { docCollection: collection, rootYDoc } = workspace;
    const observation = new Lifetime();
    this.observation = observation;
    this.storage = 'unused';
    this.metadata = 'unused';
    const orphans = new OrphanCleanup();
    observation.add(() => orphans.dispose());

    // The note list changes during a transaction of the root document, or
    // when the app learns something from the server.
    let cause: Cause | undefined;
    // The workspace opens before its note list is there. The notes that then
    // appear are not new. Every session writes with a client ID of its own, so
    // a root document without any other ID has not been loaded.
    let loading = false;
    const begin = (transaction: Y.Transaction) => {
      cause = causeOf(transaction);
      loading =
        !transaction.local &&
        [...transaction.beforeState.keys()].every(
          client => client === rootYDoc.clientID
        );
    };
    const end = () => {
      cause = undefined;
      loading = false;
    };
    let inventoryReady = true;
    if (collection.usesWorkspaceState) {
      inventoryReady = false;
      // The list subscribed first, so it changes before this does.
      const states = workspace.engine.doc.workspaceState$?.subscribe(state => {
        inventoryReady ||= !!state?.ready;
      });
      observation.add(() => states?.unsubscribe());
    }
    rootYDoc.on('beforeObserverCalls', begin);
    rootYDoc.on('afterTransaction', end);
    observation.add(() => {
      rootYDoc.off('beforeObserverCalls', begin);
      rootYDoc.off('afterTransaction', end);
    });

    const info = rootYDoc.getMap('meta');
    const renamed = ({ keysChanged }: Y.YMapEvent<unknown>) => {
      if (keysChanged.has('name')) {
        this.workspacesChanged.emit();
      }
    };
    info.observe(renamed);
    observation.add(() => info.unobserve(renamed));

    let listed = new Map<string, Listed>();
    const refresh = (initial = false) => {
      const next = new Map<string, Listed>();
      for (const [id, document] of collection.docs) {
        const meta = collection.meta?.getDocMeta(id);
        next.set(id, {
          document,
          trashed: !!meta?.trash,
          label: [meta?.title, ...(meta?.tags ?? [])].join('\0'),
        });
      }
      for (const [id, previous] of observed) {
        const current = next.get(id);
        // A replacement may reuse an ID. Invalidate the old handle even if
        // the collection never reports an intermediate deletion.
        if (current?.document !== previous.document || current.trashed) {
          previous.off();
          observed.delete(id);
        }
      }
      for (const [id, { document, trashed }] of next) {
        if (!trashed && !observed.has(id)) {
          observed.set(
            id,
            this.observeDocument(workspace, id, document, orphans)
          );
        }
      }
      const changes: [string, ChangeKind, Cause | undefined][] = [];
      if (!initial) {
        for (const id of new Set([...listed.keys(), ...next.keys()])) {
          const kind = listChange(listed.get(id), next.get(id));
          if (kind) {
            if (kind !== 'created') {
              changes.push([id, kind, cause]);
            } else if (
              collection.usesWorkspaceState &&
              workspace.engine.doc.isCreatingDoc?.(id)
            ) {
              // No transaction tells who changed a list from the server.
              changes.push([id, kind, { source: 'user' }]);
            } else {
              const known = loading || !inventoryReady;
              changes.push([id, known ? 'metadata' : kind, cause]);
            }
          }
        }
      }
      listed = next;
      if (this.storage === 'wanted') {
        this.watchStorage(workspace);
      }
      for (const [id, kind, source] of changes) {
        this.invalidate(id, kind, source);
      }
    };
    refresh(true);
    const subscription = collection.slots.docListUpdated.subscribe(() =>
      refresh()
    );
    observation.add(() => {
      subscription.unsubscribe();
      observed.forEach(({ off }) => off());
      observed.clear();
    });
    return () => {
      this.observation = undefined;
      observation.dispose();
    };
  }

  private observeDocument(
    workspace: Workspace,
    id: string,
    document: WorkspaceDocument,
    orphans: OrphanCleanup,
    renewed = false
  ) {
    const doc = document.spaceDoc;
    // Loading a note again brings nothing new. What changed while it was not
    // loaded has been reported, see watchStorage.
    const report = (change: Change) => {
      if (
        !renewed ||
        change.source !== 'remote' ||
        workspace.engine.doc.localState?.(id).loaded !== false
      ) {
        this.report(change);
      }
    };
    const schedule = () =>
      orphans.schedule(document, async signal => {
        const current = () => this.observed.get(id)?.document === document;
        if (!current()) {
          return 'done';
        }
        if (
          !document.loaded ||
          !(await this.isSettled(workspace, id, signal))
        ) {
          return 'later';
        }
        const writable = await this.docPermission?.(workspace, id);
        if (
          !current() ||
          workspace.openOptions?.isSharedMode ||
          !(writable ? writable() : this.canWriteWorkspace)
        ) {
          return 'done';
        }
        return removeOrphans(document.spaceDoc) ? 'later' : 'done';
      });
    const record = {
      document,
      revision: ++this.revision,
      off: observe(doc, id, report, schedule),
      renew: () => {
        record.off();
        record.off = this.observeDocument(
          workspace,
          id,
          document,
          orphans,
          true
        ).off;
      },
    };
    if (
      document.loaded &&
      [...doc.share.keys()].some(
        key => key.startsWith('ext:') || isTextRoot(key)
      )
    ) {
      schedule();
    }
    return record;
  }

  // An unfinished sync can still bring a block back.
  private async isSettled(
    workspace: Workspace,
    id: string,
    signal: AbortSignal
  ) {
    const states = workspace.engine.doc.docState$?.(id);
    if (!states) {
      return false;
    }
    // Part of the state comes from a worker, so never while subscribing.
    const first = Promise.withResolvers<DocState | undefined>();
    const stop = () => first.resolve(undefined);
    signal.addEventListener('abort', stop);
    const subscription = states.subscribe(first.resolve);
    try {
      const state = await first.promise;
      // A note that was created since the app started is never "ready".
      return !!state?.loaded && !state.updating && state.synced;
    } finally {
      signal.removeEventListener('abort', stop);
      subscription.unsubscribe();
    }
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
    /** Keep the content while this work goes on, see `ClosedNotes`. */
    const use = (load = false) => this.notes.use(workspace, id, document, load);
    return { workspace, document, validate, isOpen, waitForLoad, use };
  }

  require(ws?: WorkspaceInfo) {
    if (!this.workspace || (ws && ws.id !== this.workspace.id)) {
      throw new PluginError('closed', 'Workspace unavailable');
    }
    return this.workspace;
  }
}
