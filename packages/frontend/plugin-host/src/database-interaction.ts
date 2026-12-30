import { z } from 'zod';

import {
  type AccessContext,
  denied,
  openAccess,
  revisionScope,
} from './access-session';
import {
  staleView,
  viewPage,
  type ViewSnapshot,
  viewSnapshot,
  viewVersions,
} from './database-interaction-state';
import {
  noDatabaseView,
  resolveDatabaseTarget,
} from './database-interaction-target';
import {
  openDatabaseRow,
  revealDatabaseCell,
  setGroupCollapsed,
} from './database-interaction-ui';
import { parse, PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import { readNote } from './note-reader';
import { checkId, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const key = z.string().refine(validId);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .regex(/^[0-9a-f-]{36}\.[1-9]\d{0,5}$/)
    .optional(),
});
const row = z
  .object({
    blockId: key,
    viewId: key,
    version: z.string().uuid(),
    rowId: key,
    index: z.number().int().min(0).max(199999),
  })
  .strict();
const group = row.pick({ blockId: true, viewId: true, version: true }).extend({
  groupIndex: z.number().int().min(0).max(511),
  collapsed: z.boolean(),
});
const cell = row.extend({
  columnId: z.string().min(1).max(512),
  focus: z.boolean().optional(),
});
type Read = {
  check: (verifyVersion: boolean) => ViewSnapshot;
  version: string;
  signal: AbortSignal;
};

export function databaseInteractionAPI(context: AccessContext) {
  const { host } = context;
  const { binding } = host;
  const noteGrant = revisionScope(context, 'notes.read');
  const editorGrant = revisionScope(context, 'editor.observe');
  const versionOf = viewVersions();

  async function access<T>(
    workspace: WorkspaceInfo,
    docId: string,
    blockId: string,
    signal: AbortSignal | undefined,
    expected: z.infer<typeof row> | z.infer<typeof group> | undefined,
    open: boolean,
    use: (read: Read) => T | Promise<T>
  ): Promise<T> {
    const ws = { id: workspace?.id };
    checkId(ws, docId);
    const session = openAccess(
      context,
      ws,
      ['notes.read', 'editor.observe'],
      signal,
      true
    );
    const editor = host.input.current();
    let revision = 0;
    const stopAccess = binding.accessChanged.subscribe(() => {
      revision++;
    });
    const stopChange = binding.changes.subscribe(change => {
      if (change.kind === 'access' && change.docId === docId) revision++;
    });
    try {
      if (!editor || editor.store.id !== docId || binding.activeDocId !== docId)
        throw noDatabaseView();
      return await readNote(context, session, ws, docId, async note => {
        const { workspace } = session;
        const current = () => {
          note.validate();
          const meta = workspace.docCollection.meta?.getDocMeta(docId);
          if (!meta || meta.trash) throw denied();
          if (
            binding.activeDocId !== docId ||
            host.input.current() !== editor ||
            editor.store.id !== docId
          )
            throw noDatabaseView();
          const target = resolveDatabaseTarget(editor, note.body, blockId);
          const rights = binding.access?.known(workspace, docId);
          return viewSnapshot(
            target,
            binding.readOnly ||
              editor.store.readonly ||
              rights?.write === 'denied'
          );
        };
        // The native row detail includes editable fields. It has no separate
        // read-only implementation. Never route a reader into that surface.
        if (open) {
          if (current().readOnly)
            throw new PluginError(
              'unavailable',
              'Native row editing is disabled'
            );
          const writable = async () =>
            binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
          const allowed = session.core.local
            ? await bounded(() => abortable(session.signal, writable()))
            : await session.request(writable);
          if (allowed !== true) throw denied();
        }
        let confirmed = 0;
        for (
          let attempt = 0;
          attempt < 2 && confirmed !== revision;
          attempt++
        ) {
          confirmed = revision;
          await note.authorize();
        }
        const scope = noteGrant(session) + editorGrant(session);
        const snapshot = current();
        const stamp = (view: ViewSnapshot) =>
          versionOf(view, scope, binding.documentRevision(docId));
        const version = stamp(snapshot);
        const check = (verifyVersion: boolean) => {
          if (confirmed !== revision)
            throw new PluginError('unavailable', 'Database access changed');
          const latest = current();
          if (
            open &&
            (latest.readOnly ||
              (binding.access &&
                binding.access.known(workspace, docId).write !== 'allowed'))
          )
            throw denied();
          if (
            snapshot.target.renderer !== latest.target.renderer ||
            latest.target.logic !== snapshot.target.logic ||
            (expected && expected.viewId !== latest.viewId) ||
            (verifyVersion &&
              (stamp(latest) !== version ||
                (expected && expected.version !== version)))
          )
            throw staleView();
          return latest;
        };
        const value = await use({ check, version, signal: session.signal });
        check(!expected);
        return value;
      });
    } finally {
      stopChange();
      stopAccess();
      session.dispose();
    }
  }

  return {
    state(
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      input: z.infer<typeof page> = {}
    ) {
      const { signal, cursor, limit = 50 } = parse(page, input);
      return access(
        ws,
        docId,
        parse(key, blockId),
        signal,
        undefined,
        false,
        ({ check, version }) => viewPage(check(true), version, limit, cursor)
      );
    },
    openRow(
      ws: WorkspaceInfo,
      docId: string,
      input: z.infer<typeof row>,
      opts: z.infer<typeof options> = {}
    ) {
      const target = parse(row, input);
      return access(
        ws,
        docId,
        target.blockId,
        parse(options, opts).signal,
        target,
        true,
        ({ signal, check }) => openDatabaseRow(target, signal, check)
      );
    },
    setGroupCollapsed(
      ws: WorkspaceInfo,
      docId: string,
      input: z.infer<typeof group>,
      opts: z.infer<typeof options> = {}
    ) {
      const target = parse(group, input);
      return access(
        ws,
        docId,
        target.blockId,
        parse(options, opts).signal,
        target,
        false,
        ({ check }) => setGroupCollapsed(target, check)
      );
    },
    revealCell(
      ws: WorkspaceInfo,
      docId: string,
      input: z.infer<typeof cell>,
      opts: z.infer<typeof options> = {}
    ) {
      const target = parse(cell, input);
      return access(
        ws,
        docId,
        target.blockId,
        parse(options, opts).signal,
        target,
        false,
        ({ check }) => revealDatabaseCell(target, check)
      );
    },
  };
}
