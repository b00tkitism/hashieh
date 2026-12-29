import type { DataContext } from './doc-handle';
import {
  assertChangeable,
  beginCreation,
  services,
  whenSaved,
} from './doc-writes';
import { PluginError } from './errors';
import {
  organisation,
  readyOrganisation,
  visible,
  waitFor,
  watchValue,
} from './organisation-shared';
import type { Workspace, WorkspaceInfo } from './workspace';

function checkDate(date: unknown): asserts date is string {
  if (
    typeof date !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date)
  ) {
    throw new PluginError('invalid', 'Expected a date such as 2026-12-31');
  }
}

type Range = { from?: string; to?: string };

export function journalsAPI(context: DataContext) {
  const { binding, check, id: plugin } = context;

  /** Visible journals, for one date the one that the app opens first. */
  const entries = (
    core: ReturnType<typeof organisation>,
    workspace: Workspace
  ) => core.journals.all().filter(({ id }) => visible(context, workspace, id));
  const open = (ws: WorkspaceInfo) => {
    check();
    const workspace = binding.require(ws);
    return { core: organisation(context, workspace), workspace };
  };
  const listed = (
    core: ReturnType<typeof organisation>,
    workspace: Workspace,
    { from, to }: Range
  ) => {
    const days = new Map<string, string[]>();
    for (const { id, date } of entries(core, workspace)) {
      if ((from && date < from) || (to && date > to)) {
        continue;
      }
      days.set(date, [...(days.get(date) ?? []), id]);
    }
    return [...days]
      .map(([date, docIds]) => ({ date, docIds }))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
  };

  return {
    get(ws: WorkspaceInfo, date: string): string[] {
      const { core, workspace } = open(ws);
      checkDate(date);
      return entries(core, workspace).flatMap(entry =>
        entry.date === date ? entry.id : []
      );
    },
    date(ws: WorkspaceInfo, docId: string): string | undefined {
      const { core, workspace } = open(ws);
      return entries(core, workspace).find(({ id }) => id === docId)?.date;
    },
    list(ws: WorkspaceInfo, range: Range = {}) {
      const { core, workspace } = open(ws);
      for (const date of [range.from, range.to]) {
        if (date !== undefined) {
          checkDate(date);
        }
      }
      return listed(core, workspace, range);
    },
    async ensure(
      ws: WorkspaceInfo,
      date: string,
      { signal }: { signal?: AbortSignal } = {}
    ): Promise<string> {
      assertChangeable(context, binding.require(ws));
      checkDate(date);
      const creation = beginCreation(context, ws, signal);
      signal = creation.signal;
      const { core, workspace } = await readyOrganisation(context, ws, signal);
      const existing = () => {
        const all = core.journals.all().filter(entry => entry.date === date);
        const found = all.filter(({ id }) => visible(context, workspace, id));
        // Not a second one beside a journal that this account may not see.
        if (!found.length && all.some(({ id }) => binding.hasDocument(id))) {
          throw new PluginError(
            'permission_denied',
            'This account may not read that journal'
          );
        }
        return found[0]?.id;
      };
      /** The template may still be on its way, whoever asked for it. */
      const complete = async (id: string) => {
        const copy = core.journals.settled(id);
        if (copy) {
          await waitFor(context, () => copy, signal);
        }
        return id;
      };

      const found = existing();
      if (found) {
        return complete(found);
      }
      await creation.authorize();
      signal.throwIfAborted();
      // Another call may have made it meanwhile. Nothing waits from here on.
      const made = existing();
      if (made) {
        return complete(made);
      }
      const documents = services(context, workspace);
      const id = documents.newId();
      const release = binding.attribute([id], plugin);
      let keep: () => void;
      let opened: string;
      try {
        keep = documents.hold();
        opened = core.journals.create(id, date);
      } catch (error) {
        release();
        throw error;
      }
      // The app had one that was not found above, so no note has the new ID.
      if (opened !== id) {
        release();
        keep();
        if (!visible(context, workspace, opened)) {
          throw new PluginError(
            'permission_denied',
            'This account may not read that journal'
          );
        }
        return complete(opened);
      }
      // The note is theirs to use at once, so this goes on without the plugin.
      const copy = core.journals.settled(id) ?? Promise.resolve();
      copy.finally(release).catch(console.error);
      try {
        await complete(id);
      } catch (error) {
        // The caller stopped waiting. The template still needs the workspace.
        copy.finally(keep).catch(console.error);
        throw error;
      }
      await whenSaved(context, workspace, [id, ...core.storageIds], keep);
      return id;
    },
    onDidChange(ws: WorkspaceInfo, callback: () => void) {
      return watchValue(
        context,
        ws,
        'event:journals',
        (core, changed) => core.watch(changed),
        (core, workspace) => listed(core, workspace, {}),
        () => callback()
      );
    },
  };
}
