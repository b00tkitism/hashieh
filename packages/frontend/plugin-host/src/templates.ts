import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import { stale } from './confirmed-change';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { titleOf } from './doc-metadata';
import { readableSubset } from './doc-visibility';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables, bounded } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { isDenied } from './read-permission';
import { checkId, reviewedNote } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const missing = () => new PluginError('not_found', 'Template unavailable');
export const isTemplate = (docs: CoreDocuments, id: string) => {
  const row = docs.properties(id);
  return row.isTemplate === true || row.isTemplate === 'true';
};

async function authorizeApplication(
  session: AccessSession,
  data: DataContext,
  id: string
) {
  await requireWorkspace(
    session,
    'Workspace_CreateDoc',
    'Workspace_Properties_Read'
  );
  const { workspace } = session;
  if (!session.core.local) {
    const create = await session.request(async () =>
      data.binding.permission?.(
        workspace,
        'Workspace_CreateDoc',
        undefined,
        'fresh'
      )
    );
    if (create === false) throw denied();
    if (create !== true)
      throw new PluginError('offline', 'Reconnect to confirm workspace access');
  }
  if (
    !(await readableSubset(session, [id])).has(id) ||
    isDenied(data.binding, workspace, id)
  )
    throw denied();
  if (!data.binding.canWriteWorkspace) throw denied();
}

async function applyTemplate(
  session: AccessSession,
  docs: CoreDocuments,
  data: DataContext,
  access: AccessContext,
  ws: WorkspaceInfo,
  id: string,
  validate: () => void
) {
  const { workspace, signal } = session;
  await authorizeApplication(session, data, id);
  validate();
  const source = data.binding.bindDocument(ws, id, data.lifetime);
  if (!source || workspace.docCollection.meta?.getDocMeta(id)?.trash)
    throw missing();
  if (!isTemplate(docs, id))
    throw new PluginError('invalid', 'Select a note marked as a template');
  const release = docs.open(id);
  const target = docs.newId();
  let copy: Awaited<ReturnType<CoreDocuments['prepareTemplate']>> | undefined;
  let note: Awaited<ReturnType<typeof reviewedNote>> | undefined;
  try {
    await awaitTables(signal, pending => source.waitForLoad(pending));
    await readyMetadata(session, docs, 5000, [id]);
    source.validate();
    const body = source.document.spaceDoc;
    if (!titleOf(body))
      throw new PluginError('not_downloaded', 'Download the template first');
    note = await reviewedNote(access, session, id);
    if (note.doc.trashedAt !== undefined || !isTemplate(docs, id))
      throw stale();
    const properties = JSON.stringify(docs.properties(id));
    // Conversion can load assets. It must not publish a blank note even
    // momentarily, nor continue the commit after a timeout or grant change.
    await awaitTables(signal, async pending => {
      try {
        const result = await docs.prepareTemplate(id, target, pending);
        if (pending.aborted) result.dispose();
        else copy = result;
      } catch {
        pending.throwIfAborted();
        throw unavailable();
      }
    });
    if (!copy) throw unavailable();
    await authorizeApplication(session, data, id);
    await readyMetadata(session, docs, 0, [id]);
    validate();
    source.validate();
    note.validate();
    if (!data.binding.canWriteWorkspace) throw denied();
    if (
      JSON.stringify(docs.properties(id)) !== properties ||
      workspace.docCollection.docs.has(target)
    )
      throw stale();
    const keep = docs.hold();
    const done = data.binding.attribute([target], data.id);
    try {
      copy.create();
    } catch {
      if (workspace.docCollection.docs.has(target)) {
        try {
          await bounded(() => docs.discard(target)).finally(keep);
        } catch {
          throw new PluginError(
            'unavailable',
            'Copy failed. Check the note list for an incomplete copy.'
          );
        }
      } else keep();
      throw new PluginError('unavailable', 'Could not save this template');
    } finally {
      done();
    }
    await whenSaved(data, workspace, [target], keep);
    validate();
    if (!workspace.docCollection.docs.has(target)) throw unavailable();
    return target;
  } finally {
    copy?.dispose();
    note?.dispose();
    release();
  }
}

export function templatesAPI(data: DataContext, access: AccessContext) {
  return {
    async apply(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof options> = {}
    ): Promise<string> {
      checkId(ws, id);
      const { signal } = parse(options, input);
      return withMetadata(
        data,
        access,
        ws,
        'workspace.write',
        signal,
        (session, docs, validate) =>
          applyTemplate(session, docs, data, access, ws, id, validate)
      );
    },
  };
}
