import type { Doc } from 'yjs';

import {
  type AccessContext,
  type AccessSession,
  denied,
} from './access-session';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { waitForNoteDelivery } from './note-delivery';
import { isReady, waitForContent } from './read-blocks';
import { assertReadable } from './read-permission';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

export type ReadableNote = {
  id: string;
  body: Doc;
  validate: () => void;
  authorize: () => Promise<void>;
};

/** Hold one note for a short request, including while its editor is opening.
 * Resolve cloud membership before loading the body and again after waiting. */
export async function readNote<T>(
  context: AccessContext,
  session: AccessSession,
  ws: WorkspaceInfo,
  id: string,
  run: (note: ReadableNote) => Promise<T> | T
) {
  const { workspace, signal, binding } = session;
  checkId(ws, id);
  const missing = () => new PluginError('not_found', 'Note unavailable');
  const check = () => {
    session.validate();
    assertReadable(binding, workspace, id);
    if (!binding.hasDocument(id)) throw missing();
  };
  const authorized = async (initial = false) => {
    check();
    await requireWorkspace(session);
    if (!(await readableSubset(session, [id])).has(id)) {
      // Creation resolves on local save. Never guess whether an omitted ID
      // is pending or restricted. Allow one delivery wait and a new check.
      const doc = workspace.engine.doc;
      const delivered = doc.waitForSynced?.bind(doc);
      if (!initial || !delivered) throw denied();
      try {
        await session.request(pending =>
          waitForNoteDelivery(
            delivered,
            id,
            workspace.docCollection.usesWorkspaceState
              ? undefined
              : workspace.id,
            pending
          )
        );
      } catch (error) {
        session.validate();
        if (
          error instanceof PluginError &&
          (error.code === 'offline' || error.code === 'timeout')
        )
          throw error;
        throw denied();
      }
      check();
      await requireWorkspace(session);
      if (!(await readableSubset(session, [id])).has(id)) throw denied();
    }
    check();
  };
  await authorized(true);
  binding.watchStorage(workspace);
  const bound = binding.bindDocument(ws, id, context.entry.lifetime);
  if (!bound) throw missing();
  const release = bound.use(true);
  try {
    await awaitTables(signal, pending => bound.waitForLoad(pending));
    const body = bound.document.spaceDoc;
    if (!(await waitForContent(signal, workspace, id, body)))
      throw new PluginError('not_downloaded', 'Download the note first');
    const validate = () => {
      check();
      bound.validate();
      if (bound.document.spaceDoc !== body || !isReady(workspace, id, body))
        throw new PluginError('stale', 'Read the note again');
    };
    const authorize = async () => {
      await authorized();
      validate();
    };
    await authorize();
    const result = await run({ id, body, validate, authorize });
    validate();
    return result;
  } finally {
    release();
  }
}
