import type { AccessContext } from './access-session';
import { convertAPI } from './doc-convert';
import { type GetNote, noteEditor } from './doc-edit';
import {
  type Bound,
  type DataContext,
  documentHandle,
  watchDocumentAccount,
} from './doc-handle';
import { lifecycleAPI } from './doc-lifecycle';
import { linksAPI } from './doc-links';
import { PluginError } from './errors';
import { copy } from './json';
import type { Signal } from './lifetime';
import { deliver } from './observe';
import { membersAPI } from './people';
import {
  readNote,
  type ReadOptions,
  readVersions,
  waitForContent,
} from './read-blocks';
import {
  answered,
  assertReadable,
  callSignal,
  canReadDocument,
  documentAccess,
  isDenied,
} from './read-permission';
import { scanner } from './scan';
import type { KnownWorkspace, OpenTarget, WorkspaceInfo } from './workspace';
import { workspaceLifecycleAPI } from './workspace-lifecycle';
import { workspaceLimitsAPI } from './workspace-limits';
import { workspaceProfilesAPI } from './workspace-profile';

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

function isPlace(value: unknown): value is OpenTarget['at'] {
  return [undefined, 'active', 'beside', 'new-tab'].includes(value as string);
}

export function workspacesAPI(
  context: DataContext,
  collaboration: AccessContext
) {
  const { binding, check, lifetime } = context;
  const subscribe = subscriber(context);
  const describe = ({ id, activeDocId, flavour, name }: KnownWorkspace) => {
    const { workspace } = binding;
    const open = workspace?.id === id;
    const shared = open && !!workspace.openOptions?.isSharedMode;
    const kind = open ? workspace.flavour : flavour;
    const known = (open && workspace.docCollection.meta?.name) || name;
    return {
      id,
      activeDocId,
      ...(known && { name: known }),
      kind:
        !shared && (!kind || kind === 'local')
          ? ('local' as const)
          : ('cloud' as const),
      open,
      shared,
      writable: open && !shared && binding.canWriteWorkspace,
    };
  };
  const list = () => {
    const known = binding.listWorkspaces?.() ?? [];
    const { current } = binding;
    // A published page belongs to a workspace that is not in the list.
    return (
      current && !known.some(({ id }) => id === current.id)
        ? [current, ...known]
        : known
    ).map(describe);
  };
  return {
    ...workspaceLifecycleAPI(collaboration),
    ...workspaceLimitsAPI(collaboration),
    ...workspaceProfilesAPI(collaboration),
    get current() {
      check();
      const { current } = binding;
      const known = binding
        .listWorkspaces?.()
        .find(({ id }) => id === current?.id);
      return current && describe({ ...known, ...current });
    },
    list: () => {
      check();
      return list();
    },
    /** Who else belongs to a workspace. Needs `members.read`. */
    members: membersAPI(context),
    onDidOpen: (callback: (ws: ReturnType<typeof describe>) => void) =>
      subscribe('workspaces.open', binding.opened, ws =>
        callback(describe(ws))
      ),
    onDidClose: (callback: (ws: WorkspaceInfo) => void) =>
      subscribe('workspaces.close', binding.closed, callback),
    onDidChange(callback: () => void) {
      check();
      const kind = 'event:workspaces.change';
      const notify = lifetime.timed(kind, callback);
      const snapshot = () =>
        JSON.stringify(list().map(ws => ({ ...ws, activeDocId: undefined })));
      let last = snapshot();
      let queued = false;
      // Several of these can fire for one change. Compare when it is complete.
      const compare = () => {
        if (queued) {
          return;
        }
        queued = true;
        queueMicrotask(() => {
          queued = false;
          if (lifetime.disposed || !active) {
            return;
          }
          const next = snapshot();
          if (next !== last) {
            last = next;
            notify();
          }
        });
      };
      let active = true;
      const stops = [
        binding.opened,
        binding.closed,
        binding.workspacesChanged,
        binding.accessChanged,
      ].map(event => (event as Signal<unknown>).subscribe(compare));
      return lifetime.add(() => {
        active = false;
        stops.forEach(stop => stop());
      }, kind);
    },
  };
}

type CallOptions = { signal?: AbortSignal };

export function docsAPI(context: DataContext) {
  const { binding, lifetime, check, writer } = context;
  const subscribe = subscriber(context);
  // Plugins may ask for a handle at every step and never dispose one. All that
  // stays is one entry for each note, until the plugin or the workspace ends.
  const kept = new Map<object, { handles: number; end: () => void }>();
  lifetime.signal.addEventListener('abort', () =>
    kept.forEach(({ end }) => end())
  );
  const keep = ({ document, isOpen, use }: Bound) => {
    let entry = kept.get(document);
    if (!entry) {
      const release = use(true);
      const end = () => {
        stops.forEach(stop => stop());
        if (kept.get(document)?.end === end) {
          kept.delete(document);
        }
        release();
      };
      const stops = [
        binding.closed.subscribe(end),
        binding.changes.subscribe(() => {
          if (!isOpen()) {
            end();
          }
        }),
      ];
      entry = { handles: 0, end };
      kept.set(document, entry);
    }
    const current = entry;
    current.handles++;
    let used = true;
    return () => {
      if (used) {
        used = false;
        if (--current.handles === 0) {
          current.end();
        }
      }
    };
  };
  const { make, ...lifecycle } = lifecycleAPI(context);
  const edit = noteEditor(context, (ws, id, options): ReturnType<GetNote> =>
    docs.get(ws, id, options)
  );
  const docs = {
    ...lifecycle,
    edit,
    ...convertAPI(context, { edit, make }),
    ...linksAPI(context),
    scan: scanner(context),
    versions: (ws: WorkspaceInfo, options?: CallOptions) =>
      readVersions(context, ws, options?.signal),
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
    open(ws: WorkspaceInfo, id: string, target: string | OpenTarget = {}) {
      check();
      binding.require(ws);
      if (!binding.hasDocument(id)) {
        throw new PluginError('not_found', 'Document no longer available');
      }
      const { blockId, at, mode } =
        typeof target === 'string' ? { blockId: target } : target;
      if (
        !isPlace(at) ||
        ![undefined, 'page', 'edgeless'].includes(mode) ||
        !['undefined', 'string'].includes(typeof blockId)
      ) {
        throw new PluginError('invalid', 'Unknown place, mode or block');
      }
      if (!binding.openDoc) {
        throw new PluginError('unavailable', 'Navigation unavailable');
      }
      binding.openDoc(id, { blockId, at, mode });
    },
    list: (ws: WorkspaceInfo, options?: { trashed?: boolean }) => {
      check();
      const { docs, meta } = binding.require(ws).docCollection;
      return [...docs.keys()].filter(id =>
        options?.trashed
          ? !!meta?.getDocMeta(id)?.trash
          : binding.hasDocument(id)
      );
    },

    readBlocks: async (
      ws: WorkspaceInfo,
      docId: string,
      ids?: string[],
      options?: ReadOptions
    ) => (await readNote(context, ws, docId, ids, options))?.blocks,
    onDidChange: (
      ws: WorkspaceInfo,
      callback: (event: ReturnType<typeof deliver>) => void
    ) => {
      check();
      const bound = binding.require(ws);
      binding.watchStorage(bound);
      binding.watchMetadata(bound);
      const notify = lifetime.timed('event:docs.change', callback);
      const off = binding.changes.subscribe(event => {
        if (
          binding.workspace === bound &&
          (event.kind !== 'content' || !isDenied(binding, bound, event.docId))
        ) {
          return notify(deliver(event, context.id));
        }
      });
      const close = binding.closed.subscribe(() => subscription.dispose());
      let leave: (() => void) | undefined;
      const subscription = lifetime.add(() => {
        leave?.();
        off();
        close();
      }, 'event:docs.change');
      leave = watchDocumentAccount(binding, bound, subscription.dispose);
      return subscription;
    },
    async get(
      ws: WorkspaceInfo,
      docId: string,
      options?: CallOptions & { requireContent?: boolean }
    ) {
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
      const release = keep(bound);
      const restore = workspace.engine.doc.addPriority?.(docId, 100);
      try {
        await waitForLoad(options?.signal);
        validate();
        if (options?.requireContent) {
          const signal = callSignal(binding, lifetime, options.signal);
          const { spaceDoc } = document;
          if (!(await waitForContent(signal, workspace, docId, spaceDoc))) {
            throw new PluginError(
              'not_downloaded',
              'This note is not on this device yet'
            );
          }
          validate();
        }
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
        return documentHandle(context, docId, bound, canWrite, release);
      } catch (error) {
        release();
        throw error;
      } finally {
        restore?.();
      }
    },
  };
  return docs;
}
