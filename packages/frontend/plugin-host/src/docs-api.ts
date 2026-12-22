import { type DataContext, documentHandle } from './doc-handle';
import { PluginError } from './errors';
import { copy } from './json';
import type { Signal } from './lifetime';
import { readBlocks } from './read-blocks';
import { canReadDocument } from './read-permission';
import { scanner } from './scan';
import type { Change, WorkspaceInfo } from './workspace';

function subscriber({ check, lifetime }: DataContext) {
  return <T>(events: Signal<T>, callback: (value: T) => void) => {
    check();
    return lifetime.add(events.subscribe(value => callback(copy(value))));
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
      subscribe(binding.opened, callback),
    onDidClose: (callback: (ws: WorkspaceInfo) => void) =>
      subscribe(binding.closed, callback),
  };
}

export function docsAPI(context: DataContext) {
  const { binding, lifetime, check, writer } = context;
  const subscribe = subscriber(context);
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
        throw new PluginError('not_found', `Unknown document ${docId}`);
      }
      const { workspace, document, validate, waitForLoad } = bound;
      if (!document.loaded) {
        document.load();
      }
      await waitForLoad();
      validate();
      const canWrite = writer
        ? await binding.docPermission?.(workspace, docId)
        : undefined;
      validate();
      return documentHandle(context, docId, bound, canWrite, callback =>
        docs.onDidChange(ws, callback)
      );
    },
  };
  return docs;
}
