import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { copy } from './json';
import {
  changeOrganisation,
  type CoreOrganisation,
  readyOrganisation,
  remoteError,
  visible,
  waitFor,
  watchValue,
} from './organisation-shared';
import type { Workspace, WorkspaceInfo } from './workspace';

export type Collection = {
  id: string;
  name: string;
  /** The notes that were picked by hand. */
  docIds: string[];
  /** Whether filter rules add notes as well. */
  filtered: boolean;
};

function checkName(name: unknown) {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text || text.length > 500) {
    throw new PluginError(
      'invalid',
      'A collection needs a name of 1 to 500 signs'
    );
  }
  return text;
}

export function collectionsAPI(context: DataContext) {
  const { binding, lifetime, check } = context;

  // Two devices that changed one collection at once can leave two entries. The
  // app, find() and every change use the first one.
  function list(
    core: CoreOrganisation,
    workspace: Workspace,
    versions = false
  ): Collection[] {
    const unique = new Map<string, Collection>();
    for (const row of core.collections.list(versions)) {
      if (!unique.has(row.id)) {
        unique.set(row.id, row);
      }
    }
    return [...unique.values()].map(row => ({
      ...row,
      docIds: row.docIds.filter(id => visible(context, workspace, id)),
    }));
  }
  function find(core: CoreOrganisation, id: string) {
    const found = core.collections.list().find(row => row.id === id);
    if (!found) {
      throw new PluginError('not_found', `Unknown collection ${id}`);
    }
    return found;
  }
  const members = (workspace: Workspace, ids: string[]) =>
    [...new Set(ids)].filter(id => visible(context, workspace, id));

  return {
    async list(ws: WorkspaceInfo): Promise<Collection[]> {
      const { core, workspace } = await readyOrganisation(context, ws);
      return list(core, workspace);
    },
    async docs(
      ws: WorkspaceInfo,
      id: string,
      { signal }: { signal?: AbortSignal } = {}
    ): Promise<string[]> {
      const { core, workspace } = await readyOrganisation(context, ws, signal);
      find(core, id);
      let stop: (() => void) | undefined;
      try {
        const ids = await waitFor(
          context,
          () =>
            new Promise<string[]>((resolve, reject) => {
              stop = core.collections.watchDocs(id, resolve, reject);
            }),
          signal
        );
        return members(workspace, ids);
      } finally {
        stop?.();
      }
    },
    /** `callback` gets the members now, and again when they change. */
    watch(
      ws: WorkspaceInfo,
      id: string,
      callback: (docIds: string[]) => void,
      onError?: (error: PluginError) => void
    ) {
      check();
      const workspace = binding.require(ws);
      const notify = lifetime.timed('event:collections.docs', callback);
      let stop: (() => void) | undefined;
      let ids: string[] | undefined;
      let last: string | undefined;
      let active = true;
      const emit = () => {
        if (!active || !ids) {
          return;
        }
        const next = members(workspace, ids);
        // The app gives them in no fixed order.
        const key = JSON.stringify([...next].sort());
        if (key !== last) {
          last = key;
          notify(copy(next));
        }
      };
      const failed = (error: unknown) => {
        if (!active) {
          return;
        }
        if (onError) {
          onError(remoteError(error));
        } else {
          lifetime.report('event:collections.docs', error);
        }
      };
      const stops = [
        binding.accessChanged.subscribe(emit),
        binding.closed.subscribe(() => subscription.dispose()),
      ];
      const subscription = lifetime.add(() => {
        active = false;
        stop?.();
        stops.forEach(end => end());
      }, 'event:collections.docs');
      readyOrganisation(context, ws)
        .then(({ core }) => {
          if (!active) {
            return;
          }
          find(core, id);
          stop = core.collections.watchDocs(
            id,
            next => {
              ids = next;
              emit();
            },
            failed
          );
        })
        .catch(failed);
      return subscription;
    },
    async create(
      ws: WorkspaceInfo,
      { name, docIds = [] }: { name: string; docIds?: string[] }
    ): Promise<string> {
      const text = checkName(name);
      return changeOrganisation(context, ws, (core, workspace) => {
        const unknown = docIds.find(id => !visible(context, workspace, id));
        if (unknown !== undefined) {
          throw new PluginError('not_found', `Unknown document ${unknown}`);
        }
        return core.collections.create(text, [...new Set(docIds)]);
      });
    },
    async rename(ws: WorkspaceInfo, id: string, name: string) {
      const text = checkName(name);
      await changeOrganisation(context, ws, core => {
        find(core, id);
        core.collections.update(id, { name: text });
      });
    },
    async addDoc(ws: WorkspaceInfo, id: string, docId: string) {
      await changeOrganisation(context, ws, (core, workspace) => {
        const { docIds } = find(core, id);
        if (!visible(context, workspace, docId)) {
          throw new PluginError('not_found', `Unknown document ${docId}`);
        }
        if (!docIds.includes(docId)) {
          core.collections.update(id, { allowList: [...docIds, docId] });
        }
      });
    },
    /** Only from the hand-picked notes. A rule can still match it. */
    async removeDoc(ws: WorkspaceInfo, id: string, docId: string) {
      await changeOrganisation(context, ws, core => {
        const { docIds } = find(core, id);
        if (docIds.includes(docId)) {
          core.collections.update(id, {
            allowList: docIds.filter(other => other !== docId),
          });
        }
      });
    },
    async remove(ws: WorkspaceInfo, id: string) {
      await changeOrganisation(context, ws, core => {
        find(core, id);
        core.collections.remove(id);
      });
    },
    /** The list, a name, a hand-picked note or a rule changed. */
    onDidChange(ws: WorkspaceInfo, callback: () => void) {
      return watchValue(
        context,
        ws,
        'event:collections',
        (core, changed) => core.watch(changed),
        (core, workspace) => list(core, workspace, true),
        () => callback()
      );
    },
  };
}
