import { WorkspaceServerService } from '../../core/src/modules/cloud';
import { Collection } from '../../core/src/modules/collection/entities/collection';
import { CollectionStore } from '../../core/src/modules/collection/stores/collection';
import {
  CollectionRulesService,
  type FilterParams,
} from '../../core/src/modules/collection-rules';
import { DocCommentStore } from '../../core/src/modules/comment/entities/doc-comment-store';
import { SnapshotHelper } from '../../core/src/modules/comment/services/snapshot-helper';
import type { DocCommentContent } from '../../core/src/modules/comment/types';
import { WorkspaceDBService } from '../../core/src/modules/db';
import { DocsService } from '../../core/src/modules/doc';
import { JournalService } from '../../core/src/modules/journal/services/journal';
import { FolderStore } from '../../core/src/modules/organize/stores/folder';
import { WorkspaceMembersStore } from '../../core/src/modules/permissions/stores/members';
import { ShareDocsStore } from '../../core/src/modules/share-doc/stores/share-docs';
import { getAFFiNEWorkspaceSchema } from '../../core/src/modules/workspace/global-schema';
import { affineWorkspace } from './affine-workspace';
import type { CommentOp } from './comment-content';
import { coreAccess } from './core-access';
import { PluginError } from './errors';
import type { Workspace } from './workspace';

export type FolderRow = {
  id: string;
  parentId?: string | null;
  type: string;
  data: string;
  index: string;
};
export type CollectionRow = {
  id: string;
  name: string;
  docIds: string[];
  filtered: boolean;
};
export type User = { id: string; name: string; avatarUrl?: string };
export type ServerMember = User & { email?: string | null; accepted: boolean };

const day = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The app's own services for journals, folders, collections, people and
 * comments, so that they behave as for the user. Checks belong to the callers.
 */
export function coreOrganisation(source: Workspace) {
  const workspace = affineWorkspace(source);
  const { scope, engine, rootYDoc, docCollection } = workspace;
  const database = () => scope.get(WorkspaceDBService);
  const journals = () => scope.get(JournalService);
  const folders = () => scope.get(FolderStore);
  const collections = () => scope.get(CollectionStore);
  const server = () => scope.get(WorkspaceServerService).server;
  const tableIds = () => [
    database().db.folders.props.storageDocId,
    database().db.docProperties.props.storageDocId,
  ];
  const storedCollections = () => {
    const list = rootYDoc.getMap('setting').get('collections') as
      | { toArray?(): unknown[] }
      | undefined;
    return (list?.toArray?.() ?? []) as Parameters<
      CollectionStore['migrateCollectionInfo']
    >[0][];
  };
  const ruleVersions = new WeakMap<object, string>();
  function version(
    stored: ReturnType<typeof storedCollections>[number],
    rules: { filters: FilterParams[] }
  ) {
    const source = collections().ruleSource(stored, rules);
    if (!source) return;
    const token = ruleVersions.get(source) ?? crypto.randomUUID();
    ruleVersions.set(source, token);
    return token;
  }
  const commentStore = (docId: string) =>
    scope.createEntity(DocCommentStore, {
      docId,
      // The server's names for the two modes.
      getDocMode: () =>
        (database().db.docProperties.get(docId)?.primaryMode === 'edgeless'
          ? 'edgeless'
          : 'page') as ReturnType<DocCommentStore['props']['getDocMode']>,
      getDocTitle: () => docCollection.meta.getDocMeta(docId)?.title ?? '',
    });

  return {
    /** Lists are kept on this device before they are on the server. */
    local: source.flavour === 'local',

    /** The documents that hold these lists. */
    get storageIds() {
      return tableIds();
    },

    async ready(signal: AbortSignal) {
      await Promise.all(
        [rootYDoc.guid, ...tableIds()].map(id =>
          engine.doc.waitForDocLoaded(id, signal)
        )
      );
    },

    /** Anything that journals, folders or the collection list show. */
    watch(changed: () => void) {
      const docs = [
        rootYDoc,
        ...tableIds().flatMap(id => database().tableDocs.get(id) ?? []),
      ];
      docs.forEach(doc => doc.on('update', changed));
      return () => docs.forEach(doc => doc.off('update', changed));
    },

    journals: {
      /**
       * In the order of the note list, so that the first one of a date is the
       * one that the app opens, and with the properties as the app reads them,
       * which include dates that older versions stored. Trashed journals are
       * still in here.
       */
      all: () =>
        scope.get(DocsService).list.docs$.value.flatMap(doc => {
          const { journal } = doc.getProperties();
          return journal && day.test(journal)
            ? { id: doc.id, date: journal }
            : [];
        }),
      /**
       * A new journal note, made as the app makes it, with its template. Gives
       * the journal that the app has for the date, which may be an older one.
       */
      create: (id: string, date: string) =>
        journals().ensureJournalByDate(date, id).id,
      /** Settles when the template of a new journal has been copied. */
      settled: (id: string) => journals().templateCopy(id),
    },

    folders: {
      rows: (): FolderRow[] => database().db.folders.find(),
      hasFolder: (id: string) =>
        database().db.folders.get(id)?.type === 'folder',
      createFolder: (parentId: string | null, name: string, index: string) =>
        folders().createFolder(parentId, name, index),
      addLink: (
        parentId: string,
        kind: 'doc' | 'tag' | 'collection',
        targetId: string,
        index: string
      ) => folders().createLink(parentId, kind, targetId, index),
      rename: (id: string, name: string) => folders().renameNode(id, name),
      move: (id: string, parentId: string | null, index: string) =>
        folders().moveNode(id, parentId, index),
      removeFolder: (id: string) => folders().removeFolder(id),
      removeLink: (id: string) => folders().removeLink(id),
    },

    collections: {
      has: (id: string) => storedCollections().some(item => item.id === id),
      list: (versions = false): CollectionRow[] =>
        storedCollections().map(stored => {
          const { id, name, allowList, rules } =
            collections().migrateCollectionInfo(stored);
          return {
            id,
            name: name ?? '',
            docIds: [...(allowList ?? [])],
            filtered: !!rules?.filters?.length,
            ...(versions ? { ruleVersion: version(stored, rules) } : {}),
          };
        }),
      rules(id: string) {
        const stored = storedCollections().find(row => row.id === id);
        if (!stored) return;
        const { rules, allowList } =
          collections().migrateCollectionInfo(stored);
        const revision = version(stored, rules);
        if (!revision)
          throw new PluginError(
            'unavailable',
            'Cannot read this collection expression'
          );
        return {
          id,
          version: revision,
          filters: rules.filters,
          manual: [...(allowList ?? [])],
        };
      },
      setRules(id: string, filters: FilterParams[]) {
        collections().updateCollectionInfo(id, { rules: { filters } });
      },
      waitForTitles: (signal: AbortSignal) =>
        engine.indexer.waitForCompleted(signal),
      async shared(signal: AbortSignal) {
        const pages = await scope
          .get(ShareDocsStore)
          .getWorkspacesShareDocs(workspace.id, signal);
        return new Set(pages.map(page => page.id));
      },
      preview(
        filters: FilterParams[],
        manual: string[],
        next: (ids: string[]) => void,
        fail: () => void,
        immediate = false
      ) {
        const sub = scope
          .get(CollectionRulesService)
          .watchCollection(filters, manual, immediate)
          .subscribe({
            next: ({ groups, filterErrors }) => {
              if (filterErrors.some(Boolean)) fail();
              else next(groups.flatMap(group => group.items));
            },
            error: fail,
          });
        return () => sub.unsubscribe();
      },
      create: (name: string, allowList: string[]) =>
        collections().createCollection({ name, allowList }),
      update: (id: string, changes: { name?: string; allowList?: string[] }) =>
        collections().updateCollectionInfo(id, changes),
      /** Every copy, because the app deletes only the first one. */
      remove(id: string) {
        rootYDoc.transact(() => {
          do {
            collections().deleteCollection(id);
          } while (storedCollections().some(stored => stored.id === id));
        });
      },
      /** The members as the app shows them, and every later change. */
      watchDocs(
        id: string,
        next: (ids: string[]) => void,
        error: (error: unknown) => void
      ) {
        const collection = scope.createEntity(Collection, { id });
        const subscription = collection.watch().subscribe({ next, error });
        return () => {
          subscription.unsubscribe();
          collection.dispose();
        };
      },
    },

    access: coreAccess(source),
    people: {
      me(): User | undefined {
        const account =
          source.flavour === 'local' ? null : server()?.account$.value;
        return account
          ? {
              id: account.id,
              name: account.label,
              ...(account.avatar && { avatarUrl: account.avatar }),
            }
          : undefined;
      },
      watchMe(changed: () => void) {
        const subscription =
          source.flavour === 'local'
            ? undefined
            : server()?.account$.subscribe(changed);
        return () => subscription?.unsubscribe();
      },
      /** The most that the server sends for one request. */
      pageSize: 100,
      async members(
        skip: number,
        take: number,
        signal: AbortSignal
      ): Promise<ServerMember[]> {
        const { members } = await scope
          .get(WorkspaceMembersStore)
          .fetchMembers(workspace.id, skip, take, signal);
        return members.map(({ id, name, email, avatarUrl, status }) => ({
          id,
          name: name ?? '',
          email,
          ...(avatarUrl && { avatarUrl }),
          accepted: status === 'Accepted',
        }));
      },
    },

    comments: {
      /** Whether this kind of block stores each prop path as its own key. */
      flat(flavour: string) {
        const schema = getAFFiNEWorkspaceSchema().get(flavour);
        return schema && !!schema.model.isFlatData;
      },
      list: (docId: string, after?: string) =>
        commentStore(docId).listComments({ after, first: 100 }),
      subscribe(
        docId: string,
        next: () => void,
        error: (error: unknown) => void,
        complete: () => void
      ) {
        const subscription = commentStore(docId)
          .subscribeCommentChanged()
          .subscribe({ next, error, complete });
        return () => subscription.unsubscribe();
      },
      /** The format of the comment editor, one paragraph for each line. */
      async content(
        lines: CommentOp[][],
        preview?: string,
        mode?: 'page' | 'edgeless'
      ): Promise<DocCommentContent> {
        const helper = scope.get(SnapshotHelper);
        const store = await helper.createStore();
        const note = store?.getModelsByFlavour('affine:note')[0];
        const first = note?.children[0];
        if (!store || !note || !first?.text) {
          throw new Error('Could not write the comment');
        }
        lines.forEach((line, index) => {
          const paragraph =
            index === 0
              ? first
              : store.getModelById(
                  store.addBlock('affine:paragraph', {}, note)
                );
          if (!paragraph?.text) throw new Error('Missing comment paragraph');
          for (const { insert, attributes } of line)
            paragraph.text.insert(
              insert,
              paragraph.text.length,
              attributes ?? {}
            );
        });
        const snapshot = helper.getSnapshot(store);
        if (!snapshot) {
          throw new Error('Could not write the comment');
        }
        return { snapshot, ...(preview && { preview }), ...(mode && { mode }) };
      },
      create: (docId: string, content: DocCommentContent) =>
        commentStore(docId).createComment({ content }),
      reply: (docId: string, commentId: string, content: DocCommentContent) =>
        commentStore(docId).createReply(commentId, { content }),
      resolve: (docId: string, commentId: string, resolved: boolean) =>
        commentStore(docId).resolveComment(commentId, resolved),
      update: (docId: string, id: string, content: DocCommentContent) =>
        commentStore(docId).updateComment(id, { content }),
      updateReply: (docId: string, id: string, content: DocCommentContent) =>
        commentStore(docId).updateReply(id, { content }),
      remove: (docId: string, id: string) =>
        commentStore(docId).deleteComment(id),
      removeReply: (docId: string, id: string) =>
        commentStore(docId).deleteReply(id),
    },
  };
}

export type CoreOrganisation = ReturnType<typeof coreOrganisation>;

export function organisationServices() {
  const known = new WeakMap<Workspace, CoreOrganisation>();
  return (workspace: Workspace) => {
    let services = known.get(workspace);
    if (!services) {
      services = coreOrganisation(workspace);
      known.set(workspace, services);
    }
    return services;
  };
}
