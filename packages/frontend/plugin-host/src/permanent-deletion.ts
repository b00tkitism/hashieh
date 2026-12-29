import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { CoreOrganisation } from './core-organisation';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import { remoteError } from './organisation-shared';
import { reviewedNote } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

type Review = NonNullable<
  Awaited<ReturnType<CoreOrganisation['access']['reviewDeletion']>>['review']
>;
const required = ['docs.delete', 'workspace.write'] as const;

export function permanentDeletion(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const {
    host: { binding },
    entry,
  } = context;
  return async (
    ws: WorkspaceInfo,
    id: string,
    options?: { signal?: AbortSignal }
  ) => {
    if (
      typeof id !== 'string' ||
      !id ||
      id.length > 512 ||
      id === ws?.id ||
      /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(id)
    ) {
      throw new PluginError('invalid', 'Expected a note ID');
    }
    const session = openAccess(context, ws, required, options?.signal, true);
    const { workspace, signal, core } = session;
    const { docCollection } = workspace;
    let note: Awaited<ReturnType<typeof reviewedNote>> | undefined;
    try {
      return await confirmedChange(context, session, confirm, async () => {
        note = await reviewedNote(context, session, id);
        const {
          doc: { title, trashedAt: trashDate },
          docs,
          validate,
        } = note;
        if (trashDate === undefined) throw stale();
        let review: Review | undefined;
        let local: { updatedAt: number; rootUpdatedAt: number } | undefined;
        const authorize = async () => {
          validate();
          if (core.local) {
            const revision = await abortable(
              signal,
              bounded(() => docs.localTrashRevision(id, signal))
            );
            validate();
            if (!revision) throw unavailable();
            if (
              local &&
              (revision.updatedAt !== local.updatedAt ||
                revision.rootUpdatedAt !== local.rootUpdatedAt)
            )
              throw stale();
            local = revision;
            const allowed = await abortable(
              signal,
              bounded(() => binding.permission?.(workspace, 'Doc_Delete', id))
            );
            validate();
            if (allowed === false) throw denied();
            if (allowed !== true) throw unavailable();
            return;
          }
          const snapshot = await session.request(inner =>
            core.access.reviewDeletion(id, inner)
          );
          validate();
          const next = snapshot?.review;
          if (next === null) throw stale();
          if (
            !next ||
            next.kind !== 'delete_trashed' ||
            next.workspaceId !== workspace.id ||
            next.docId !== id ||
            !Number.isSafeInteger(next.updatedAt) ||
            next.updatedAt <= 0 ||
            (next.rootUpdatedAt !== null &&
              (!Number.isSafeInteger(next.rootUpdatedAt) ||
                next.rootUpdatedAt <= 0)) ||
            !Number.isSafeInteger(next.reviewedAt) ||
            next.reviewedAt <= 0
          )
            throw unavailable();
          if (next.accountId !== session.account?.id) throw denied();
          // The shared list may have been renamed on another client just
          // before review, without changing the note body or Trash date.
          if (next.rootUpdatedAt !== null) {
            if (typeof snapshot.sharedTitle !== 'string') throw unavailable();
            if (snapshot.sharedTitle !== title) throw stale();
          } else if (snapshot.sharedTitle !== null) throw unavailable();
          if (
            next.trashedAt !== trashDate ||
            (review &&
              (next.updatedAt !== review.updatedAt ||
                next.rootUpdatedAt !== review.rootUpdatedAt))
          )
            throw stale();
          // Keep the first deadline. Re-reading access does not renew consent.
          review ??= { ...next };
        };
        await authorize();

        return {
          proposal: {
            kind: 'permanent-deletion',
            doc: { id, title, trashedAt: trashDate },
          },
          authorize,
          async commit() {
            validate();
            const release = binding.trackRemoval(id, entry.manifest.id);
            let keep: (() => void) | undefined;
            let confirmed = false;
            const saving = new AbortController();
            const timer = setTimeout(
              () =>
                saving.abort(
                  new PluginError('timeout', 'Check Trash before trying again')
                ),
              30000
            );
            try {
              keep = docs.hold();
              validate();
              const deletion = core.local
                ? local && docs.deleteLocalTrash(id, trashDate, title, local)
                : review && docs.deleteCloudTrash(id, review);
              if (!deletion) throw unavailable();
              const result = await abortable(saving.signal, deletion);
              if (result?.stale) throw stale();
              if (
                result?.deletedDocIds?.length !== 1 ||
                result.deletedDocIds[0] !== id
              )
                throw unavailable();
              confirmed = true;
              await docs.listed(
                () => !docCollection.docs.has(id),
                saving.signal
              );
              await docs.saved([], saving.signal);
              return 'deleted' as const;
            } catch (error) {
              if (error instanceof PluginError) throw error;
              throw new PluginError(
                remoteError(error).code,
                'Check Trash before trying again'
              );
            } finally {
              clearTimeout(timer);
              release(confirmed);
              keep?.();
            }
          },
        };
      });
    } finally {
      note?.dispose();
      session.dispose();
    }
  };
}
