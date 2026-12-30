import type { ReviewedNote } from '@affine/realtime';

import { scoped } from './access-control';
import type { AccessContext, AccessSession } from './access-session';
import { denied, unavailable } from './access-session';
import { stale } from './confirmed-change';
import { services } from './doc-writes';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import { isDenied } from './read-permission';
import type { WorkspaceInfo } from './workspace';

/** Watch the exact note, including a loaded body that is already in Trash. */
export async function reviewedNote(
  { host: { binding } }: AccessContext,
  session: AccessSession,
  id: string
) {
  const { workspace, signal } = session;
  const docs = services({ binding }, workspace);
  await awaitTables(signal, pending => docs.ready(pending));
  session.validate();
  if (isDenied(binding, workspace, id)) throw denied();
  const { docCollection } = workspace;
  const document = docCollection.docs.get(id);
  const meta = docCollection.meta?.getDocMeta(id);
  if (!document || !meta)
    throw new PluginError('not_found', 'Note unavailable');
  const { title = '', trashDate, createDate, updatedDate } = meta;
  const trash = !!meta.trash;
  if (trash && !timestamp(trashDate)) throw stale();
  if (typeof title !== 'string') throw unavailable();
  const body = document.spaceDoc;
  let changed = false;
  const bodyChanged = () => {
    changed = true;
  };
  const off = binding.changes.subscribe(event => {
    if (event.docId === id) changed = true;
  });
  body.on('update', bodyChanged);
  return {
    doc: { id, title, ...(trash ? { trashedAt: trashDate } : {}) },
    docs,
    validate() {
      session.validate();
      if (session.core.local && !binding.canWriteWorkspace)
        throw new PluginError('read_only', 'Workspace is read-only');
      if (isDenied(binding, workspace, id)) throw denied();
      const current = docCollection.meta?.getDocMeta(id);
      if (
        changed ||
        docCollection.docs.get(id) !== document ||
        document.spaceDoc !== body ||
        !current ||
        !!current.trash !== trash ||
        current.trashDate !== trashDate ||
        (current.title ?? '') !== title ||
        current.createDate !== createDate ||
        current.updatedDate !== updatedDate
      )
        throw stale();
    },
    dispose() {
      off();
      body.off('update', bodyChanged);
    },
  };
}

export function timestamp(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 8640000000000000
  );
}

export function validId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    id !== '.' &&
    id !== '..' &&
    /^[A-Za-z0-9._~-]{1,512}$/.test(id)
  );
}

export function checkId(ws: WorkspaceInfo, id: string) {
  if (!validId(id) || id === ws?.id)
    throw new PluginError('invalid', 'Expected a note ID');
}

export function checkReview<Review extends ReviewedNote>(
  session: AccessSession,
  note: Awaited<ReturnType<typeof reviewedNote>>,
  snapshot: { review: Review | null; sharedTitle: string | null },
  previous?: Review
) {
  if (snapshot?.review === null) throw stale();
  if (!snapshot?.review) throw unavailable();
  const review = scoped(session, snapshot.review);
  const { revision: r } = review;
  if (
    review.docId !== note.doc.id ||
    typeof review.connectionId !== 'string' ||
    !review.connectionId ||
    review.connectionId.length > 512 ||
    typeof review.permissionGeneration !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/.test(review.permissionGeneration) ||
    !timestamp(review.reviewedAt) ||
    !r ||
    !timestamp(r.updatedAt) ||
    (r.lifecycleUpdatedAt !== null && !timestamp(r.lifecycleUpdatedAt)) ||
    (r.trashedAt !== null && !timestamp(r.trashedAt)) ||
    (r.rootUpdatedAt !== null && !timestamp(r.rootUpdatedAt))
  )
    throw unavailable();
  if (r.rootUpdatedAt !== null) {
    if (typeof snapshot.sharedTitle !== 'string') throw unavailable();
    if (snapshot.sharedTitle !== note.doc.title) throw stale();
  } else if (snapshot.sharedTitle !== null) throw unavailable();
  if (r.trashedAt !== (note.doc.trashedAt ?? null)) throw stale();
  if (
    previous &&
    (previous.connectionId !== review.connectionId ||
      previous.permissionGeneration !== review.permissionGeneration ||
      previous.revision.updatedAt !== r.updatedAt ||
      previous.revision.rootUpdatedAt !== r.rootUpdatedAt ||
      previous.revision.lifecycleUpdatedAt !== r.lifecycleUpdatedAt ||
      review.reviewedAt < previous.reviewedAt ||
      review.reviewedAt - previous.reviewedAt > 120000)
  )
    throw stale();
  return review;
}
