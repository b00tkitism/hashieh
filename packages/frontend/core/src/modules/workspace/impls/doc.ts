import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import {
  AwarenessStore,
  type Doc,
  type ExtensionType,
  type GetStoreOptions,
  keepPositionsRight,
  StoreContainer,
  Text,
  type YBlock,
} from '@blocksuite/affine/store';
import { Awareness } from 'y-protocols/awareness.js';
import * as Y from 'yjs';

import type { WorkspaceImpl } from './workspace';

type DocOptions = {
  id: string;
  collection: WorkspaceImpl;
  doc: Y.Doc;
};

export class DocImpl implements Doc {
  private readonly _collection: WorkspaceImpl;

  private _storeContainer: StoreContainer;

  /** Whether the app has used this document, and not only work in the background. */
  private _retained = false;

  private _isOpeningTemporarily = false;

  private readonly _initSpaceDoc = () => {
    if (!this.workspace.usesWorkspaceState) {
      // This is a piece of old version compatible code. The old version relies on the subdoc instance on `spaces`.
      // So if there is no subdoc on spaces, we will create it.
      // new version no longer needs subdoc on `spaces`.
      let subDoc = this.rootDoc.getMap('spaces').get(this.id);
      if (!subDoc) {
        subDoc = new Y.Doc({
          guid: this.id,
        });
        this.rootDoc.getMap('spaces').set(this.id, subDoc);
      }
    }

    const spaceDoc = new Y.Doc({ guid: this.id });
    spaceDoc.clientID = this.rootDoc.clientID;
    keepPositionsRight(spaceDoc);
    this._loaded = false;

    return spaceDoc;
  };

  private _loaded!: boolean;

  /** Indicate whether the block tree is ready */
  private _ready = false;

  protected _yBlocks: Y.Map<YBlock>;

  /**
   * @internal Used for convenient access to the underlying Yjs map,
   * can be used interchangeably with ySpace
   */
  protected _ySpaceDoc: Y.Doc;

  readonly storeExtensions: ExtensionType[] = [];

  awarenessStore: AwarenessStore;

  readonly id: string;

  readonly rootDoc: Y.Doc;

  get blobSync() {
    return this.workspace.blobSync;
  }

  get workspace() {
    return this._collection;
  }

  get isEmpty() {
    return this._yBlocks.size === 0;
  }

  get loaded() {
    return this._loaded;
  }

  get meta() {
    return this.workspace.meta.getDocMeta(this.id);
  }

  get ready() {
    return this._ready;
  }

  get spaceDoc() {
    return this._ySpaceDoc;
  }

  get yBlocks() {
    return this._yBlocks;
  }

  constructor({ id, collection, doc }: DocOptions) {
    this._collection = collection;
    this.id = id;
    this.rootDoc = doc;
    this._ySpaceDoc = this._initSpaceDoc() as Y.Doc;
    this.awarenessStore = new AwarenessStore(new Awareness(this._ySpaceDoc));

    this._yBlocks = this._ySpaceDoc.getMap('blocks');
    this._storeContainer = new StoreContainer(this);
  }

  clear() {
    this._yBlocks.clear();
  }

  get removeStore() {
    return this._storeContainer.removeStore;
  }

  private _destroy() {
    if (this._loaded) {
      this.workspace.onUnloadDoc?.(this._ySpaceDoc);
    }
    this.awarenessStore.destroy();
    this._ySpaceDoc.destroy();
    this._loaded = false;
  }

  dispose() {
    this._destroy();

    if (this.ready) {
      this._yBlocks.clear();
    }
  }

  getStore({
    readonly,
    query,
    provider,
    extensions,
    id,
  }: GetStoreOptions = {}) {
    this._retained ||= !this._isOpeningTemporarily;
    const storeExtensions = getStoreManager()
      .config.init()
      .featureFlag(this.workspace.featureFlagService)
      .value.get('store');
    const exts = storeExtensions
      .concat(extensions ?? [])
      .concat(this.storeExtensions);
    const extensionSet = new Set(exts);

    return this._storeContainer.getStore({
      id,
      readonly,
      query,
      provider,
      extensions: Array.from(extensionSet),
    });
  }

  /**
   * Load for work in the background. Once that is saved, `unload` frees the
   * document again, unless the app has loaded it or opened a store meanwhile.
   */
  loadTemporarily() {
    this._isOpeningTemporarily = true;
    try {
      this.load();
    } finally {
      this._isOpeningTemporarily = false;
    }
  }

  /**
   * A store of its own for work in the background, with the class of its texts.
   * Dispose it once `unload` has freed the document. While the document stays,
   * use the same store again: its models live as long as the document.
   */
  openTemporaryStore() {
    this._isOpeningTemporarily = true;
    try {
      const id = this.workspace.idGenerator();
      const store = this.getStore({ id });
      this._storeContainer.removeStore({ id });
      return { store: store.load(), Text };
    } finally {
      this._isOpeningTemporarily = false;
    }
  }

  /**
   * Free a document that only `loadTemporarily` has loaded. It can be loaded
   * again, with another `spaceDoc`. Unsaved changes would be lost. Returns
   * false if the app uses the document.
   */
  unload() {
    if (this._retained || !this._ready) {
      return false;
    }
    const user = this.awarenessStore.awareness.getLocalState()?.user;
    this._destroy();
    this._ready = false;
    // Not with the client ID of before. A change made before the stored content
    // is back would then reuse numbers that Yjs has already given away.
    this._ySpaceDoc = new Y.Doc({ guid: this.id });
    this._yBlocks = this._ySpaceDoc.getMap('blocks');
    this.awarenessStore = new AwarenessStore(new Awareness(this._ySpaceDoc));
    if (user) {
      this.awarenessStore.awareness.setLocalStateField('user', user);
    }
    this._storeContainer = new StoreContainer(this);
    return true;
  }

  load(initFn?: () => void): this {
    this._retained ||= !this._isOpeningTemporarily;
    if (this.ready) {
      return this;
    }

    this.spaceDoc.load();
    this.workspace.onLoadDoc?.(this.spaceDoc);
    this.workspace.onLoadAwareness?.(this.awarenessStore.awareness);

    initFn?.();

    this._loaded = true;
    this._ready = true;

    return this;
  }

  remove() {
    this._destroy();
    if (!this.workspace.usesWorkspaceState)
      this.rootDoc.getMap('spaces').delete(this.id);
  }
}
