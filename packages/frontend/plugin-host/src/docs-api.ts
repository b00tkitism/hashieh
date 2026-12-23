import { type DataContext, documentHandle } from './doc-handle';
import { PluginError } from './errors';
import { copy } from './json';
import type { Signal } from './lifetime';
import { deliver } from './observe';
import { readBlocks } from './read-blocks';
import {
  answered,
  assertReadable,
  callSignal,
  canReadDocument,
  documentAccess,
  isDenied,
} from './read-permission';
import { scanner } from './scan';
import type { WorkspaceInfo } from './workspace';

function subscriber({ check, lifetime }: DataContext) {
  return <T>(kind: string, events: Signal<T>, callback: (value: T) => void) => {
    check();
    const notify = lifetime.timed(`event:${kind}`, callback);
    return lifetime.add(
      events.subscribe(value => notify(copy(value))),
      `event:${kind}`
    );
  };
}

export function workspacesAPI(context: DataContext) {
  const { binding, check } = context;
  const subscribe = subscriber(context);
  return {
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
      subscribe('workspaces.open', binding.opened, callback),
    onDidClose: (callback: (ws: WorkspaceInfo) => void) =>
      subscribe('workspaces.close', binding.closed, callback),
  };
}

type CallOptions = { signal?: AbortSignal };

export function docsAPI(context: DataContext) {
  const { binding, lifetime, check, writer } = context;
  const subscribe = subscriber(context);
  const docs = {
    scan: scanner(binding, lifetime),
    async access(ws: WorkspaceInfo, id: string, options?: CallOptions) {
      check();
      return documentAccess(binding, lifetime, ws, id, options?.signal);
    },
    canRead(ws: WorkspaceInfo, id: string, options?: CallOptions) {
      check();
      return canReadDocument(binding, lifetime, ws, id, options?.signal);
    },
    title(ws: WorkspaceInfo, id: string) {
      check();
      const workspace = binding.require(ws);
      return binding.hasDocument(id) && !isDenied(binding, workspace, id)
        ? workspace.docCollection.meta?.getDocMeta(id)?.title
        : undefined;
    },
    onDidChangeActive: (callback: (ws?: WorkspaceInfo) => void) =>
      subscribe('docs.active', binding.activeChanged, callback),
    current: async (options?: CallOptions) => {
      check();
      const ws = binding.current;
      if (!ws?.activeDocId || !binding.hasDocument(ws.activeDocId)) {
        return;
      }
      try {
        const handle = await docs.get(ws, ws.activeDocId, options);
        return binding.activeDocId === ws.activeDocId ? handle : undefined;
      } catch (error) {
        // The app shows no note either.
        if (
          error instanceof PluginError &&
          error.code === 'permission_denied'
        ) {
          return undefined;
        }
        throw error;
      }
    },
    open(ws: WorkspaceInfo, id: string, blockId?: string) {
      check();
      binding.require(ws);
      if (!binding.hasDocument(id)) {
        throw new PluginError('not_found', 'Document no longer available');
      }
      if (!binding.openDoc) {
        throw new PluginError('unavailable', 'Navigation unavailable');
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
      options?: { textRuns?: boolean; signal?: AbortSignal }
    ) {
      return readBlocks(
        binding,
        lifetime,
        ws,
        docId,
        ids,
        options?.textRuns === true,
        options?.signal
      );
    },
    onDidChange: (
      ws: WorkspaceInfo,
      callback: (event: ReturnType<typeof deliver>) => void
    ) => {
      check();
      const bound = binding.require(ws);
      binding.watchStorage(bound);
      const notify = lifetime.timed('event:docs.change', callback);
      const off = binding.changes.subscribe(event => {
        if (binding.workspace === bound) {
          return notify(deliver(event, context.id));
        }
      });
      const close = binding.closed.subscribe(() => subscription.dispose());
      const subscription = lifetime.add(() => {
        off();
        close();
      }, 'event:docs.change');
      return subscription;
    },
    async get(ws: WorkspaceInfo, docId: string, options?: CallOptions) {
      options?.signal?.throwIfAborted();
      const bound = binding.bindDocument(ws, docId, lifetime);
      if (!bound) {
        throw new PluginError('not_found', `Unknown document ${docId}`);
      }
      const { workspace, document, waitForLoad } = bound;
      const validate = () => {
        bound.validate();
        assertReadable(binding, workspace, docId);
      };
      validate();
      if (!document.loaded) {
        document.load();
      }
      await waitForLoad(options?.signal);
      validate();
      const permission = binding.docPermission;
      let canWrite: (() => boolean) | undefined;
      if (writer && permission) {
        let granted: (() => boolean) | undefined;
        canWrite = () => granted?.() === true;
        await answered(
          callSignal(binding, lifetime, options?.signal),
          async () => {
            granted = await permission(workspace, docId);
            // The handle may have been returned without waiting any longer.
            binding.accessChanged.emit();
          }
        );
      } else {
        binding.access?.refresh(docId);
      }
      validate();
      return documentHandle(context, docId, bound, canWrite);
    },
  };
  return docs;
}
