import type { CommentEntryQuery, CommentEntrySnapshot } from '@affine/realtime';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  readAccess,
  unavailable,
} from './access-session';
import {
  checkCommentSize,
  commentContent,
  commentLines,
  type CommentText,
} from './comment-content';
import type { CommentAnchor } from './comments';
import { PluginError } from './errors';
import { person } from './people';
import { assertReadable } from './read-permission';
import { checkId, timestamp, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const read = ['comments.read'] as const;
const changed = () =>
  new PluginError('stale', 'The discussion changed. Reload it before editing.');
type Options = { signal?: AbortSignal };
type Cursor = Options & { after?: string; threadId?: string; limit?: number };
const missing = () => new PluginError('not_found', 'Comment unavailable');

function item(row: CommentEntrySnapshot) {
  if (
    !row ||
    !validId(row.id) ||
    !validId(row.threadId) ||
    (row.kind !== 'reply' && row.kind !== 'comment') ||
    (row.kind === 'comment') !== (row.threadId === row.id) ||
    !row.user ||
    !validId(row.user.id) ||
    typeof row.user.name !== 'string' ||
    (row.user.avatarUrl != null && typeof row.user.avatarUrl !== 'string') ||
    !timestamp(row.createdAt) ||
    !timestamp(row.updatedAt) ||
    (row.mode !== 'page' && row.mode !== 'edgeless') ||
    typeof row.resolved !== 'boolean'
  )
    throw unavailable();
  const content = row.content as {
    snapshot?: { blocks?: unknown };
    preview?: unknown;
  } | null;
  return {
    id: row.id,
    kind: row.kind,
    threadId: row.threadId,
    author: person({
      id: row.user.id,
      name: row.user.name,
      avatarUrl: row.user.avatarUrl ?? undefined,
    }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    resolved: row.resolved,
    mode: row.mode,
    ...(typeof content?.preview === 'string' && { quote: content.preview }),
    ...commentContent(content?.snapshot?.blocks),
  };
}
export function commentDetails(
  context: AccessContext,
  marks: (
    ws: WorkspaceInfo,
    docId: string,
    signal: AbortSignal
  ) => Promise<Map<string, CommentAnchor[]>>,
  written: (session: AccessSession, docId: string) => void
) {
  const { binding } = context.host;

  function check(session: AccessSession, docId: string) {
    session.validate();
    if (!binding.hasDocument(docId))
      throw new PluginError('not_found', 'Note unavailable');
    assertReadable(binding, session.workspace, docId);
  }
  async function entries(
    session: AccessSession,
    query: Omit<CommentEntryQuery, 'workspaceId'>
  ) {
    const { docId, id, threadId, limit, after } = query;
    check(session, docId);
    const page = scoped(
      session,
      await session.request(signal =>
        session.core.access.commentEntries(query, signal)
      )
    );
    check(session, docId);
    if (
      page.docId !== docId ||
      !Array.isArray(page.items) ||
      page.items.length > limit ||
      typeof page.stale !== 'boolean' ||
      typeof page.hasMore !== 'boolean' ||
      (page.hasMore && (!page.items.length || !!id))
    )
      throw unavailable();
    if (page.stale) throw changed();
    const seen = new Set(after ? [after] : []);
    const items = page.items.map(row => {
      const result = item(row);
      if (
        seen.has(row.id) ||
        (id
          ? row.id !== id
          : threadId
            ? row.kind !== 'reply' || row.threadId !== threadId
            : row.kind !== 'comment')
      )
        throw unavailable();
      seen.add(row.id);
      return result;
    });
    return {
      items,
      ...(page.hasMore && { nextAfter: items[items.length - 1].id }),
    };
  }
  async function find(session: AccessSession, docId: string, id: string) {
    if (!validId(id))
      throw new PluginError('invalid', 'Expected a comment or reply ID');
    const { items } = await entries(session, { docId, id, limit: 1 });
    if (!items[0]) throw missing();
    return items[0];
  }
  async function replace(
    ws: WorkspaceInfo,
    docId: string,
    id: string,
    version: number | undefined,
    text: CommentText,
    signal?: AbortSignal
  ) {
    checkId(ws, docId);
    if (!validId(id))
      throw new PluginError('invalid', 'Expected a comment or reply ID');
    // Capture the proposed edit before looking up the current entry.
    let draft: CommentText;
    try {
      draft = structuredClone(text);
    } catch {
      throw new PluginError('invalid', 'Expected a comment');
    }
    return readAccess(
      context,
      ws,
      version === undefined
        ? ['comments.write']
        : ['comments.read', 'comments.write'],
      signal,
      async session => {
        const accountId = session.account?.id;
        if (!accountId) throw unavailable();
        const previous = await find(session, docId, id);
        if (version !== undefined && previous.updatedAt !== version)
          throw changed();
        const rich = previous.body.paragraphs.flat();
        if (
          !previous.body.complete ||
          (version === undefined &&
            rich.some(span => span.kind !== 'text' || span.style))
        )
          throw new PluginError(
            'unavailable',
            'Edit this content in the native comment editor'
          );
        const mentions = rich.flatMap(span =>
          span.kind === 'mention' ? [span.memberId] : []
        );
        const lines = commentLines(draft, mentions);
        const { snapshot } = await session.request(() =>
          session.core.comments.content(lines)
        );
        checkCommentSize(snapshot);
        check(session, docId);
        const result = scoped(
          session,
          await session.request(signal =>
            session.core.access.replaceComment(
              {
                accountId,
                docId,
                id,
                kind: previous.kind,
                expectedUpdatedAt: previous.updatedAt,
                snapshot,
              },
              signal
            )
          )
        );
        if (result.docId !== docId) throw unavailable();
        if (result.status === 'stale') throw changed();
        if (
          result.status !== 'updated' ||
          !timestamp(result.updatedAt) ||
          result.updatedAt <= previous.updatedAt
        )
          throw unavailable();
        check(session, docId);
        written(session, docId);
        return { updatedAt: result.updatedAt };
      }
    );
  }
  return {
    find,
    check,
    async page(
      ws: WorkspaceInfo,
      docId: string,
      { threadId, after, limit = 20, signal }: Cursor = {}
    ) {
      checkId(ws, docId);
      if (
        (threadId !== undefined && !validId(threadId)) ||
        (after !== undefined && !validId(after)) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        throw new PluginError(
          'invalid',
          'Expected comment IDs and a limit of 1 to 50'
        );
      return readAccess(context, ws, read, signal, session =>
        entries(session, { docId, threadId, after, limit })
      );
    },
    async get(ws: WorkspaceInfo, docId: string, id: string, options?: Options) {
      checkId(ws, docId);
      return readAccess(context, ws, read, options?.signal, async session => {
        check(session, docId);
        const anchors = await marks(ws, docId, session.signal);
        const entry = await find(session, docId, id);
        return { ...entry, anchors: anchors.get(entry.threadId) ?? [] };
      });
    },
    async open(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      options?: Options
    ) {
      checkId(ws, docId);
      return readAccess(context, ws, read, options?.signal, async session => {
        if (!binding.waitForNavigation || !binding.openDoc) throw unavailable();
        await session.request(binding.waitForNavigation);
        const entry = await find(session, docId, id);
        check(session, docId);
        binding.openDoc(docId, { commentId: entry.threadId, mode: entry.mode });
        return { threadId: entry.threadId };
      });
    },
    async edit(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      expectedUpdatedAt: number,
      text: CommentText,
      options?: Options
    ) {
      if (!timestamp(expectedUpdatedAt))
        throw new PluginError('invalid', 'Expected an update timestamp');
      return replace(ws, docId, id, expectedUpdatedAt, text, options?.signal);
    },
    async update(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      text: string,
      options?: Options
    ) {
      if (typeof text !== 'string')
        throw new PluginError('invalid', 'Expected plain text');
      await replace(ws, docId, id, undefined, text, options?.signal);
    },
  };
}
