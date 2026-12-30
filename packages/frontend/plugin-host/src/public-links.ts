import { scoped } from './access-control';
import {
  type AccessContext,
  denied,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { copyReviewedLink, reviewedClipboard } from './clipboard';
import {
  type ConfirmChange,
  confirmedChange,
  type LinkMode,
  stale,
} from './confirmed-change';
import type { CoreOrganisation } from './core-organisation';
import { PluginError } from './errors';
import { isDenied } from './read-permission';
import { checkId, checkReview, reviewedNote, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

type Options = { signal?: AbortSignal };
type Access = CoreOrganisation['access'];
type Review = NonNullable<
  Awaited<ReturnType<Access['reviewPublication']>>['review']
>;
const results = {
  publish: 'published',
  'change-mode': 'changed',
  'copy-link': 'copied',
  'revoke-link': 'revoked',
} as const;
type Kind = keyof typeof results;

function publicationMode(mode: unknown): LinkMode {
  if (mode === 0) return 'page';
  if (mode === 1) return 'edgeless';
  throw unavailable();
}

function actionFor(kind: Kind, mode?: LinkMode): Review['action'] {
  if (kind === 'revoke-link') return 'revoke';
  if (kind === 'copy-link') return 'copy';
  if (mode !== 'page' && mode !== 'edgeless')
    throw new PluginError('invalid', 'Expected page or edgeless');
  return kind === 'publish' ? `publish_${mode}` : `change_${mode}`;
}

export function publicLinksAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { binding } = context.host;

  async function request<K extends Kind>(
    ws: WorkspaceInfo,
    id: string,
    kind: K,
    mode?: LinkMode,
    options?: Options
  ): Promise<(typeof results)[K] | 'cancelled'> {
    checkId(ws, id);
    const action = actionFor(kind, mode);
    const session = openAccess(
      context,
      ws,
      ['links.read', kind === 'copy-link' ? 'links.copy' : 'links.publish'],
      options?.signal
    );
    const { access } = session.core;
    let note: Awaited<ReturnType<typeof reviewedNote>> | undefined;
    const clipboard = kind === 'copy-link' ? reviewedClipboard() : undefined;
    try {
      return await confirmedChange(context, session, confirm, async () => {
        const target = (note = await reviewedNote(context, session, id));
        if (target.doc.trashedAt !== undefined && kind !== 'revoke-link')
          throw stale();
        const url = access.publicUrl(id);
        if (!url || !validId(session.workspace.id)) throw unavailable();
        function validate() {
          target.validate();
          if (access.publicUrl(id) !== url) throw stale();
        }
        const read = async (previous?: Review) => {
          validate();
          const response = await session.request(signal =>
            access.reviewPublication(id, action, signal)
          );
          validate();
          const review = checkReview(session, target, response, previous);
          if (review.action !== action) throw unavailable();
          if (previous && review.currentMode !== previous.currentMode)
            throw stale();
          return review;
        };
        const first = structuredClone(await read());
        const current =
          first.currentMode === null
            ? null
            : publicationMode(first.currentMode);
        if ((kind === 'publish') !== (current === null) || mode === current)
          throw stale();
        return {
          proposal: { kind, doc: target.doc, url, current, mode },
          accepted: clipboard?.accepted,
          async authorize() {
            await read(first);
          },
          async commit() {
            validate();
            if (clipboard) {
              await copyReviewedLink(clipboard, url);
            } else {
              const result = await session.request(signal =>
                access.applyPublication(first, signal)
              );
              if (result?.stale === true) throw stale();
              if (
                result?.stale !== false ||
                scoped(session, result).docId !== id ||
                (kind === 'revoke-link'
                  ? result.mode !== null
                  : publicationMode(result.mode) !== mode)
              )
                throw unavailable();
            }
            return results[kind];
          },
        };
      });
    } finally {
      clipboard?.dispose();
      note?.dispose();
      session.dispose();
    }
  }

  return {
    async get(ws: WorkspaceInfo, id: string, options?: Options) {
      checkId(ws, id);
      return readAccess(
        context,
        ws,
        ['links.read'],
        options?.signal,
        async session => {
          if (isDenied(binding, session.workspace, id)) throw denied();
          const state = scoped(
            session,
            await session.request(signal =>
              session.core.access.publicState(id, signal)
            )
          );
          if (state.docId !== id) throw unavailable();
          if (isDenied(binding, session.workspace, id)) throw denied();
          return state.mode === null
            ? { published: false as const }
            : { published: true as const, mode: publicationMode(state.mode) };
        }
      );
    },
    async list(
      ws: WorkspaceInfo,
      options?: Options & { limit?: number; after?: string }
    ) {
      const { after, limit = 25 } = options ?? {};
      if (after !== undefined) checkId(ws, after);
      if (!Number.isInteger(limit) || limit < 1 || limit > 50)
        throw new PluginError('invalid', 'Expected a limit between 1 and 50');
      return readAccess(
        context,
        ws,
        ['links.read'],
        options?.signal,
        async session => {
          const state = scoped(
            session,
            await session.request(signal =>
              session.core.access.publicList(after, limit, signal)
            )
          );
          if (!Array.isArray(state.items) || state.items.length > limit)
            throw unavailable();
          const seen = new Set([after, session.workspace.id]);
          const items = state.items.map(row => {
            const id = row?.docId;
            if (!validId(id) || seen.has(id)) throw unavailable();
            if (isDenied(binding, session.workspace, id)) throw denied();
            seen.add(id);
            return { id, mode: publicationMode(row.mode) };
          });
          const { nextAfter } = state;
          if (nextAfter === undefined) return { items };
          if (items.length !== limit || nextAfter !== items.at(-1)?.id)
            throw unavailable();
          return { items, nextAfter };
        }
      );
    },
    requestPublish: (
      ws: WorkspaceInfo,
      id: string,
      mode: LinkMode,
      options?: Options
    ) => request(ws, id, 'publish', mode, options),
    requestChangeMode: (
      ws: WorkspaceInfo,
      id: string,
      mode: LinkMode,
      options?: Options
    ) => request(ws, id, 'change-mode', mode, options),
    requestRevoke: (ws: WorkspaceInfo, id: string, options?: Options) =>
      request(ws, id, 'revoke-link', undefined, options),
    requestCopy: (ws: WorkspaceInfo, id: string, options?: Options) =>
      request(ws, id, 'copy-link', undefined, options),
  };
}
