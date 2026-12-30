import { I18n } from '@affine/i18n';
import type { TrashReview } from '@affine/realtime';
import { type DocMode } from '@blocksuite/affine/model';
import { Text } from '@blocksuite/affine/store';
import * as Y from 'yjs';

import { initDocFromProps } from '../../core/src/blocksuite/initialization';
import { generateUrl } from '../../core/src/components/hooks/affine/use-share-url';
import { WorkspaceServerService } from '../../core/src/modules/cloud';
import { WorkspaceDBService } from '../../core/src/modules/db';
import { DocsService } from '../../core/src/modules/doc';
import { DocPropertiesStore } from '../../core/src/modules/doc/stores/doc-properties';
import {
  FavoriteService,
  type FavoriteSupportTypeUnion,
} from '../../core/src/modules/favorite';
import { resolveLinkToDoc } from '../../core/src/modules/navigation/utils';
import { databaseTagColorToAffineLabel } from '../../core/src/modules/tag/entities/utils';
import { TemplateDocSettingStore } from '../../core/src/modules/template-doc/store/setting';
import type { TemplateDocSettings } from '../../core/src/modules/template-doc/type';
import { WorkspacesService } from '../../core/src/modules/workspace';
import { WorkspaceImpl } from '../../core/src/modules/workspace/impls/workspace';
import {
  type WorkspacePropertyFilter,
  WorkspacePropertyService,
  type WorkspacePropertyType,
} from '../../core/src/modules/workspace-property';
import {
  hasChoices,
  isTypedProperty,
  optionKey,
  type PropertyChoice,
  propertyChoices,
  type TypedProperty,
} from '../../core/src/modules/workspace-property/typed';
import { affineWorkspace } from './affine-workspace';
import { addBlocks, type NewBlockTree } from './block-types';
import { type Content, insertContent, prepareReplacement } from './copy-blocks';
import { coreNoteAppearance } from './core-appearance';
import { coreEditorPreferences } from './core-editor-preferences';
import { type Cause, causeOf } from './observe';
import { noteTransfer, type Transfer, transfersOf } from './transfers';
import type { Workspace } from './workspace';

type TagRecord = { id: string; name: string; color: string };
type StoredTag = Y.Map<unknown>;
export type NewDocument = {
  title: string;
  mode?: DocMode;
  blocks: NewBlockTree[];
  /** What was read from a file, instead of blocks. */
  content?: Content;
  transfers?: Transfer[];
};
export type DocumentLink = {
  doc: string;
  block?: string;
  element?: string;
  mode?: DocMode;
};

// The application keeps its own data current when a change carries this.
const force = { force: true };
// These columns say nothing that a plugin can read with docs.meta.
const internalColumns = new Set([
  'id',
  'createdBy',
  'updatedBy',
  'edgelessColorTheme',
  'pageWidth',
  'integrationType',
]);

// A table holds one root for each row. Reading a row gives its root another
// identity, so take the names before anyone reads.
function watchTable(
  table: Y.Doc,
  changed: (rows: string[], cause: Cause) => void
) {
  const pending = new WeakMap<Y.Transaction, string[]>();
  const collect = (transaction: Y.Transaction) => {
    const names = new Map<object, string>();
    table.share.forEach((root, name) => names.set(root, name));
    const rows: string[] = [];
    for (const [type, columns] of transaction.changed) {
      const row = names.get(type);
      if (
        row !== undefined &&
        [...columns].some(key => key !== null && !internalColumns.has(key))
      ) {
        rows.push(row);
      }
    }
    pending.set(transaction, rows);
  };
  const finish = (transaction: Y.Transaction) => {
    const rows = pending.get(transaction);
    if (rows?.length) {
      changed(rows, causeOf(transaction));
    }
  };
  table.on('beforeObserverCalls', collect);
  table.on('afterTransaction', finish);
  return () => {
    table.off('beforeObserverCalls', collect);
    table.off('afterTransaction', finish);
  };
}

/**
 * The app's own services for notes, so that defaults, dates and events are the
 * same as for the user. Checks belong to the callers.
 */
export function coreDocuments(source: Workspace) {
  const workspace = affineWorkspace(source);
  const { scope, engine, docCollection, rootYDoc } = workspace;
  const shared = !!source.openOptions?.isSharedMode;
  const docs = () => scope.get(DocsService);
  const store = () => scope.get(DocPropertiesStore);
  const definitions = () => scope.get(WorkspacePropertyService);
  const favorites = () => scope.get(FavoriteService).favoriteList;
  const database = () => scope.get(WorkspaceDBService);
  const baseUrl = () =>
    scope.get(WorkspaceServerService).server?.baseUrl ?? location.origin;
  // A new native write to the same position is still a new revision. Weak
  // keys keep only entries that still exist in the app's personal table.
  const positions = new WeakMap<Y.Item, string>();
  const fieldVersions = new Map<
    string,
    { snapshot: string; version: string }
  >();
  const templateSettings = () => scope.get(TemplateDocSettingStore);
  let currentTemplates:
    | { sources: (object | undefined)[]; version: string }
    | undefined;
  const favoriteTable = () =>
    database().userdataDB$.value.favorite.props.storageDocId;
  // Reading favorites of a published page would create an empty list.
  const tables = () => [
    database().db.docProperties.props.storageDocId,
    database().db.docCustomPropertyInfo.props.storageDocId,
    ...(shared ? [] : [favoriteTable()]),
  ];

  // Another device may add a tag at the same time. The app replaces whole
  // lists, and then one of the two is lost. So change single entries.
  const meta = () => rootYDoc.getMap<unknown>('meta');
  const tagOptions = () => {
    const properties = meta().get('properties');
    const tags = properties instanceof Y.Map && properties.get('tags');
    const options = tags instanceof Y.Map && tags.get('options');
    return options instanceof Y.Array
      ? (options as Y.Array<StoredTag>)
      : undefined;
  };
  const tagIndex = (id: string) =>
    tagOptions()
      ?.toArray()
      .findIndex(tag => tag instanceof Y.Map && tag.get('id') === id) ?? -1;
  const pages = (id?: string) => {
    const list = meta().get('pages');
    return list instanceof Y.Array
      ? (list.toArray() as unknown[]).filter(
          (page): page is Y.Map<unknown> =>
            page instanceof Y.Map && (id === undefined || page.get('id') === id)
        )
      : [];
  };
  const removeTags = (page: Y.Map<unknown>, ids: ReadonlySet<string>) => {
    const tags = page.get('tags');
    if (tags instanceof Y.Array) {
      for (let index = tags.length - 1; index >= 0; index--) {
        if (ids.has(tags.get(index) as string)) {
          tags.delete(index);
        }
      }
    }
  };

  const touched = new Map<string, { again: boolean }>();

  return {
    newId: () => docCollection.idGenerator(),
    appearance: coreNoteAppearance(workspace),
    editorPreferences: coreEditorPreferences(workspace),

    /** The app's converters, which are large, and what they need to know. */
    async converter() {
      const { exportNote, markdownReader, readContent } =
        await import('./convert');
      return {
        exportNote,
        markdownReader,
        readContent,
        source: (mayRead: (id: string) => boolean) => ({
          id: workspace.id,
          titles: docCollection.meta.docMetas.filter(({ id }) => mayRead(id)),
          async readFile(key: string) {
            const file = await engine.blob.get(key);
            return file
              ? new Blob([new Uint8Array(file.data)], { type: file.mime })
              : null;
          },
        }),
      };
    },

    // Tags and collection rules live in the workspace root. No note bodies
    // are needed to know when these tables can be read.
    catalogIds: () => [...new Set([rootYDoc.guid, ...tables()])],
    watchCatalog(changed: () => void) {
      const storage = database().tableDocs;
      const inputs = [
        rootYDoc,
        ...tables().flatMap(id => storage.get(id) ?? []),
      ];
      for (const doc of inputs) doc.on('update', changed);
      const inventory = docCollection.slots.docListUpdated.subscribe(changed);
      return () => {
        inventory.unsubscribe();
        for (const doc of inputs) doc.off('update', changed);
      };
    },

    /** Until what this device has of the note list and the tables is there. */
    async ready(signal: AbortSignal) {
      await Promise.all(
        [rootYDoc.guid, ...tables()].map(id =>
          engine.doc.waitForDocLoaded(id, signal)
        )
      );
    },

    /** Keep the workspace running when the user leaves it. */
    hold: () =>
      scope.get(WorkspacesService).open({ metadata: workspace.meta }).dispose,

    /** Until these notes and the data about them are on this device. */
    async saved(ids: string[], signal: AbortSignal) {
      const creating = ids.filter(id => engine.doc.isCreatingDoc(id));
      await Promise.all([
        ...[rootYDoc.guid, ...tables(), ...ids].map(id =>
          engine.doc.waitForUpdated(id, signal)
        ),
        ...creating.map(id =>
          this.listed(() => !engine.doc.isCreatingDoc(id), signal)
        ),
      ]);
    },

    /** Until the note list agrees. */
    listed: (test: () => boolean, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (test()) {
          resolve();
          return;
        }
        const end = () => {
          subscription.unsubscribe();
          signal.removeEventListener('abort', abort);
        };
        const abort = () => {
          end();
          reject(signal.reason);
        };
        const subscription = docCollection.slots.docListUpdated.subscribe(
          () => {
            if (test()) {
              end();
              resolve();
            }
          }
        );
        signal.addEventListener('abort', abort);
        if (signal.aborted) {
          abort();
        }
      }),

    /** Prepare a native template copy off the live document list. Capture
     * per-block transfers while the native transformer assigns new IDs. */
    async prepareTemplate(
      sourceId: string,
      target: string,
      signal: AbortSignal
    ) {
      const rootDoc = new Y.Doc();
      const temporary = new WorkspaceImpl({ id: workspace.id, rootDoc });
      let ready = false,
        disposed = false;
      const dispose = () => {
        if (disposed) return;
        disposed = true;
        temporary.dispose();
        rootDoc.destroy();
      };
      try {
        signal.throwIfAborted();
        signal.addEventListener('abort', dispose, { once: true });
        temporary.meta.initialize();
        const staged = temporary.createDoc(target).getStore({ id: target });
        initDocFromProps(staged);
        const doc = staged.spaceDoc;
        const transfers: Transfer[] = [];
        const track = (tx: Y.Transaction) =>
          transfers.push(...(transfersOf(tx) ?? []));
        doc.on('afterTransaction', track);
        try {
          await docs().copyTemplateContent(sourceId, staged, { signal });
          signal.throwIfAborted();
        } finally {
          doc.off('afterTransaction', track);
        }
        if (!staged.root?.children.length) throw new Error('Empty template');
        const properties = docs().templateProperties(sourceId);
        ready = true;
        return {
          dispose,
          create: () => {
            this.create(target, {
              title: '',
              blocks: [],
              transfers,
              content: {
                doc,
                blocks: [],
                isWhole: true,
                origins: new Map(),
                references: new Map(),
              },
            });
            store().updateDocProperties(target, properties);
          },
        };
      } finally {
        signal.removeEventListener('abort', dispose);
        if (!ready) dispose();
      }
    },
    create(
      id: string,
      { title, mode, blocks, content, transfers }: NewDocument
    ) {
      const replace = content?.isWhole
        ? prepareReplacement(content)
        : undefined;
      let complete = false;
      docs().createDoc({
        id,
        title,
        primaryMode: mode,
        docProps: {
          onStoreLoad(note, { noteId, paragraphId }) {
            if (replace) {
              note.transact(() => {
                replace(note.spaceDoc);
                for (const transfer of transfers ?? [])
                  noteTransfer(note.spaceDoc, transfer);
                complete = true;
              });
              return;
            }
            if (!(content ?? { blocks }).blocks.length) {
              complete = true;
              return;
            }
            note.transact(() => {
              if (content) {
                insertContent(content, note.spaceDoc, noteId, 0);
              } else {
                addBlocks(note, Text, blocks, noteId);
              }
              const empty = note.getBlock(paragraphId);
              if (empty) {
                note.deleteBlock(empty.model);
              }
              complete = true;
            });
          },
        },
      });
      // BlockSuite can report a failed transaction through its error hook
      // and then return normally. An incomplete note is never a success.
      if (!complete) throw new Error('Could not write all note content');
      // Otherwise the note could be listed before its text is stored.
      const restore = engine.doc.addPriority(id, 1000);
      engine.doc
        .waitForUpdated(id)
        .catch(() => {})
        .finally(restore);
    },
    duplicate: (id: string, target: string) => docs().duplicate(id, target),
    /** Remove a note that could not be finished. */
    async discard(id: string) {
      await docs().list.docsMap$.value.get(id)?.deletePermanently();
    },
    async localTrashRevision(id: string, signal: AbortSignal) {
      if (workspace.flavour !== 'local' || engine.usesWorkspaceState) return;
      const clocks = await Promise.all(
        [id, rootYDoc.guid].map(async key => {
          await engine.doc.waitForUpdated(key, signal);
          return (
            await engine.doc.storage.getDocTimestamp(key)
          )?.timestamp.getTime();
        })
      );
      const [updatedAt, rootUpdatedAt] = clocks;
      if (!updatedAt || !rootUpdatedAt) return;
      return { updatedAt, rootUpdatedAt };
    },
    deleteCloudTrash(id: string, review: TrashReview) {
      if (
        workspace.flavour === 'local' ||
        engine.usesWorkspaceState !== (review.rootUpdatedAt === null)
      )
        return;
      return engine.doc.applyDocLifecycle(id, review);
    },
    /** Call only after host review. Refuse missing or no longer trashed records. */
    deleteLocalTrash(
      id: string,
      trashDate: number,
      title: string,
      revision: { updatedAt: number; rootUpdatedAt: number }
    ) {
      const current = docCollection.meta.getDocMeta(id);
      const record = docs().list.docsMap$.value.get(id);
      if (
        workspace.flavour !== 'local' ||
        !record ||
        !current?.trash ||
        current.trashDate !== trashDate
      )
        return;
      return engine.doc.applyDocLifecycle(id, {
        kind: 'delete_local_trash',
        docId: id,
        workspaceId: workspace.id,
        title,
        trashedAt: trashDate,
        ...revision,
      });
    },
    async moveToTrash(id: string) {
      await docs().list.docsMap$.value.get(id)?.moveToTrash();
    },
    async restore(id: string) {
      await docs().list.docsMap$.value.get(id)?.restoreFromTrash();
    },
    /** The app then keeps the date of the last change. */
    open: (id: string) => docs().open(id).release,
    /** A plugin has changed a note, which the app only notices if it is open. */
    touch(id: string) {
      if (docs().pool.objects.has(id)) {
        return;
      }
      const recent = touched.get(id);
      if (recent) {
        recent.again = true;
        return;
      }
      docCollection.meta.setDocMeta(id, { updatedDate: Date.now() });
      // As often as the app does it.
      const entry = { again: false };
      touched.set(id, entry);
      setTimeout(() => {
        touched.delete(id);
        if (entry.again && docCollection.docs.has(id)) {
          this.touch(id);
        }
      }, 1000);
    },

    hasTag: (id: string) => tagIndex(id) >= 0,
    tags(): TagRecord[] {
      return (tagOptions()?.toArray() ?? []).flatMap(tag => {
        const id = tag instanceof Y.Map && tag.get('id');
        return typeof id === 'string'
          ? {
              id,
              name: String(tag.get('value') ?? ''),
              color: databaseTagColorToAffineLabel(
                String(tag.get('color') ?? '')
              ),
            }
          : [];
      });
    },
    createTag(name: string, color: string) {
      const id = docCollection.idGenerator();
      const now = Date.now();
      const values = { id, value: name, color, createDate: now };
      const tag = { ...values, updateDate: now };
      const options = tagOptions();
      if (options) {
        rootYDoc.transact(
          () => options.push([new Y.Map(Object.entries<unknown>(tag))]),
          force
        );
      } else {
        docCollection.meta.setProperties({
          ...docCollection.meta.properties,
          tags: { options: [tag] },
        });
      }
      return id;
    },
    updateTag(id: string, values: { value?: string; color?: string }) {
      rootYDoc.transact(() => {
        const tag = tagOptions()?.get(tagIndex(id));
        for (const [key, value] of Object.entries(values)) {
          if (value !== undefined) {
            tag?.set(key, value);
          }
        }
        tag?.set('updateDate', Date.now());
      }, force);
    },
    taggedDocs: (id: string) =>
      pages().flatMap(page => {
        const tags = page.get('tags');
        return tags instanceof Y.Array && tags.toArray().includes(id)
          ? [String(page.get('id'))]
          : [];
      }),
    removeTag(id: string) {
      rootYDoc.transact(() => {
        const index = tagIndex(id);
        if (index >= 0) {
          tagOptions()?.delete(index);
        }
        pages().forEach(page => removeTags(page, new Set([id])));
      }, force);
    },
    onDidChangeTags(changed: () => void) {
      const listener = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
        const map: object = meta();
        const about = events.some(({ target, changes }) => {
          if (target === map) {
            return changes.keys.has('properties');
          }
          let type: Y.AbstractType<unknown> = target;
          while (type.parent && (type.parent as object) !== map) {
            type = type.parent as Y.AbstractType<unknown>;
          }
          return type._item?.parentSub === 'properties';
        });
        if (about) {
          changed();
        }
      };
      meta().observeDeep(listener);
      return () => meta().unobserveDeep(listener);
    },

    setTitle: (id: string, title: string) =>
      docCollection.meta.setDocMeta(id, { title }),
    changeTags(id: string, added: string[], removed: string[]) {
      if (!pages(id).length) {
        // The server keeps the list, and nothing about this note is stored yet.
        docCollection.meta.setDocMeta(id, { tags: [] });
      }
      rootYDoc.transact(() => {
        // Two devices can each have created an entry for the same note.
        for (const page of pages(id)) {
          let tags = page.get('tags');
          if (!(tags instanceof Y.Array)) {
            tags = Y.Array.from(Array.isArray(tags) ? tags : []);
            page.set('tags', tags);
          }
          const list = tags as Y.Array<string>;
          removeTags(page, new Set(removed));
          const present = new Set(list.toArray());
          const missing = added.filter(tag => !present.has(tag));
          if (missing.length) {
            list.push(missing);
          }
        }
      }, force);
    },

    properties: (id: string): Record<string, unknown> =>
      store().getDocProperties(id),
    setProperties(id: string, values: Record<string, string | boolean>) {
      store().updateDocProperties(id, values);
    },
    personalTemplates: {
      table: () => templateSettings().storageDocId,
      read() {
        const { settings, sources } = templateSettings().readSetting();
        if (
          !currentTemplates ||
          sources.some(
            (item, index) => item !== currentTemplates?.sources[index]
          )
        ) {
          currentTemplates = { sources, version: crypto.randomUUID() };
        }
        return { settings, version: currentTemplates.version };
      },
      update: (patch: TemplateDocSettings) =>
        templateSettings().updateSettings(patch),
    },
    personalFavorites: {
      matches: (owner: string) =>
        !shared &&
        favoriteTable() ===
          database().userdataDB(owner).favorite.props.storageDocId,
      rows: () => favorites().sortedList$.value,
      version(type: FavoriteSupportTypeUnion, id: string) {
        const table = database().tableDocs.get(favoriteTable());
        const item = table?.share.get(type + ':' + id)?._map.get('index');
        if (!item || item.deleted) return;
        const token = positions.get(item) ?? crypto.randomUUID();
        positions.set(item, token);
        return token;
      },
      add: (type: FavoriteSupportTypeUnion, id: string, index: string) =>
        favorites().add(type, id, index),
      move: (type: FavoriteSupportTypeUnion, id: string, index: string) =>
        favorites().reorder(type, id, index),
      remove: (type: FavoriteSupportTypeUnion, id: string) =>
        favorites().remove(type, id),
    },
    favorites: () =>
      new Set(
        shared
          ? []
          : favorites().list$.value.flatMap(({ type, id }) =>
              type === 'doc' ? id : []
            )
      ),
    setFavorite(id: string, favorite: boolean) {
      if (favorite) {
        favorites().add('doc', id);
      } else {
        favorites().remove('doc', id);
      }
    },

    /** Load the app's labels and filter methods only on demand. The view
     * classes, native ordering keys and system values never leave the host. */
    async propertyLayout() {
      const { WorkspacePropertyTypes } =
        await import('../../core/src/components/workspace-property-types');
      return () => {
        const all = definitions().sortedProperties$.value;
        const live = new Set(all.map(f => f.id));
        for (const id of fieldVersions.keys())
          if (!live.has(id)) fieldVersions.delete(id);
        const table = database().tableDocs.get(
          database().db.docCustomPropertyInfo.props.storageDocId
        );
        return all.map(row => {
          const { id, type: stored, name, index, show } = row;
          const options = hasChoices(stored) ? propertyChoices(row) : undefined;
          const type = Object.hasOwn(WorkspacePropertyTypes, stored)
            ? stored
            : 'unknown';
          const info = WorkspacePropertyTypes[type];
          const map = table?.share.get(id)?._map;
          const snapshot = JSON.stringify([
            stored,
            name,
            index,
            show,
            options,
            ...[
              'name',
              'index',
              'show',
              'type',
              'isDeleted',
              'additionalData',
              ...(options?.map(o => optionKey(o.id)) ?? []),
            ].map(k => map?.get(k)?.id),
          ]);
          let revision = fieldVersions.get(id);
          if (revision?.snapshot !== snapshot) {
            revision = { snapshot, version: crypto.randomUUID() };
            fieldVersions.set(id, revision);
          }
          return {
            index: index ?? '',
            field: {
              id,
              type,
              name: name || I18n.t(info.name),
              show: show ?? 'always-show',
              ...(options && { options }),
              builtIn:
                !isTypedProperty(type) &&
                !['text', 'number', 'date', 'checkbox', 'unknown'].includes(
                  type
                ),
              readOnly:
                (type === 'person' && workspace.flavour === 'local') ||
                [
                  'createdAt',
                  'updatedAt',
                  'createdBy',
                  'updatedBy',
                  'unknown',
                ].includes(type),
              operators: Object.keys(
                info.filterMethod ?? {}
              ) as WorkspacePropertyFilter<WorkspacePropertyType>[],
              version: revision.version,
            },
          };
        });
      };
    },
    arrangeField(
      id: string,
      patch: {
        index?: string;
        show?: 'always-hide' | 'always-show' | 'hide-when-empty';
      }
    ) {
      definitions().updatePropertyInfo(id, patch);
    },
    definitions: () =>
      definitions().sortedProperties$.value.map(({ id, name, type, show }) => ({
        id,
        name: name ?? '',
        type: type as string,
        show: show ?? undefined,
      })),
    typedCell(id: string, fieldId: string) {
      const db = database();
      const column = 'custom:' + fieldId;
      const table = db.tableDocs.get(db.db.docProperties.props.storageDocId);
      const item = table?.share.get(id)?._map.get(column);
      return {
        raw: store().getDocProperties(id)[column] as unknown,
        clock: item?.id,
        deleted: item?.deleted,
      };
    },
    /** Also of a property that was removed. */
    storedType: (id: string): string | undefined =>
      database().db.docCustomPropertyInfo.get(id)?.type,
    createDefinition: (definition: {
      id?: string;
      name: string;
      type: 'text' | 'number' | 'checkbox' | 'date' | TypedProperty;
      additionalData?: { options: PropertyChoice[] };
      show?: 'always-show' | 'always-hide' | 'hide-when-empty';
    }) =>
      definitions().createProperty({
        ...definition,
        index: definitions().indexAt('after'),
        isDeleted: false,
      }).id,
    renameTypedField(
      id: string,
      name: string | undefined,
      labels: PropertyChoice[]
    ) {
      definitions().updatePropertyInfo(id, {
        ...(name !== undefined && { name }),
        ...Object.fromEntries(labels.map(o => [optionKey(o.id), o.name])),
      });
    },
    updateDefinition(
      id: string,
      values: {
        name?: string;
        show?: 'always-show' | 'always-hide' | 'hide-when-empty';
      }
    ) {
      definitions().updatePropertyInfo(id, values);
    },
    removeDefinition: (id: string) => definitions().removeProperty(id),
    onDidChangeDefinitions(changed: () => void) {
      const subscription = definitions().properties$.subscribe(changed);
      return () => subscription.unsubscribe();
    },

    /** Changes to properties and favorites, by note. */
    watch(changed: (ids: string[], cause: Cause) => void) {
      const { db, tableDocs, userdataDB$ } = database();
      const properties = tableDocs.get(db.docProperties.props.storageDocId);
      const stop = properties && watchTable(properties, changed);
      if (shared) {
        return () => stop?.();
      }
      let stopFavorites: (() => void) | undefined;
      // The list belongs to an account, which can be known a moment later.
      const accounts = userdataDB$.subscribe(({ favorite }) => {
        stopFavorites?.();
        const table = tableDocs.get(favorite.props.storageDocId);
        stopFavorites =
          table &&
          watchTable(table, (rows, cause) => {
            const ids = rows.flatMap(row =>
              row.startsWith('doc:') ? row.slice(4) : []
            );
            if (ids.length) {
              changed(ids, cause);
            }
          });
      });
      return () => {
        stop?.();
        accounts.unsubscribe();
        stopFavorites?.();
      };
    },

    link: ({ doc, block, element, mode }: DocumentLink) =>
      generateUrl({
        baseUrl: baseUrl(),
        workspaceId: encodeURIComponent(workspace.id),
        pageId: encodeURIComponent(doc),
        blockIds: block === undefined ? undefined : [block],
        elementIds: element === undefined ? undefined : [element],
        mode,
      }),
    parseLink(url: string) {
      const base = baseUrl();
      const path = url.startsWith(`${base}/`) ? url.slice(base.length) : url;
      // Browsers give the schemes of the mobile apps no origin to compare.
      return resolveLinkToDoc(
        path,
        path.startsWith('/') ? 'http://localhost' : base
      );
    },
  };
}

export type CoreDocuments = ReturnType<typeof coreDocuments>;

export function documentServices() {
  const known = new WeakMap<Workspace, CoreDocuments>();
  return (workspace: Workspace) => {
    let services = known.get(workspace);
    if (!services) {
      services = coreDocuments(workspace);
      known.set(workspace, services);
    }
    return services;
  };
}
