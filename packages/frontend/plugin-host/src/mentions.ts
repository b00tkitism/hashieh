import type {
  MentionFailure,
  MentionRequest,
  MentionReview,
} from '@affine/realtime';
import * as Y from 'yjs';
import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import {
  checkCommentSize,
  commentLines,
  type CommentSpan,
} from './comment-content';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { PluginError } from './errors';
import { stableText } from './json';
import { person } from './people';
import { waitForContent } from './read-blocks';
import {
  checkId,
  checkReview,
  reviewedNote,
  timestamp,
  validId,
} from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const memberId = z.string().max(100).refine(validId);
const offset = z.number().int().min(0).max(65536);
const note = z
  .object({
    memberId,
    blockId: z.string().max(100).refine(validId),
    offset,
    expectedText: z.string().max(65536),
    mode: z.enum(['page', 'edgeless']).optional(),
  })
  .strict();
const update = note.extend({
  expectedMention: z
    .object({
      member: memberId,
      notification: z.string().max(512).refine(validId).optional(),
    })
    .strict(),
});
const comment = z
  .object({
    memberId,
    offset,
    threadId: z.string().refine(validId).optional(),
    text: z
      .string()
      .max(4000)
      .refine(
        s =>
          !s.includes('\r') &&
          !s.includes('\0') &&
          !/[\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/u.test(s) &&
          s.split('\n').length <= 64
      ),
  })
  .strict();
type Note = z.infer<typeof note>;
type Update = z.infer<typeof update>;
type Comment = z.infer<typeof comment>;
type Options = { signal?: AbortSignal };
type Recipient = MentionReview['recipient'];
function identity(value: Recipient) {
  if (!value || !validId(value.id) || typeof value.name !== 'string')
    throw unavailable();
  return person(value);
}
function result<T extends object>(value: T | MentionFailure): T {
  if (!value || typeof value !== 'object') throw unavailable();
  if (!('error' in value)) return value;
  if (value.error === 'stale') throw stale();
  if (value.error === 'limit' || value.error === 'not_found')
    throw new PluginError(value.error, 'Mention unavailable');
  throw unavailable();
}

function message({ text, offset, memberId }: Comment) {
  const paragraphs: CommentSpan[][] = [[]];
  const add = (part: string) => {
    const lines = part.split('\n');
    for (const [index, line] of lines.entries()) {
      if (index) paragraphs.push([]);
      if (line)
        paragraphs[paragraphs.length - 1].push({ kind: 'text', text: line });
    }
  };
  add(text.slice(0, offset));
  paragraphs[paragraphs.length - 1].push({ kind: 'mention', memberId });
  add(text.slice(offset));
  return commentLines({ paragraphs }, [memberId]);
}

function validateAudience(
  first: MentionReview,
  request: MentionRequest,
  actor: string,
  previous?: MentionReview
) {
  const { recipient, others, thread, published } = first;
  const target = identity(recipient);
  const old = request.draft.kind === 'note' ? request.draft.replace : undefined;
  const replaced = first.replaced && identity(first.replaced);
  if (replaced?.id !== old?.member) throw unavailable();
  const threadId =
    request.draft.kind === 'comment' ? request.draft.threadId : null;
  if (
    stableText(first.request) !== stableText(request) ||
    target.id !== request.memberId ||
    typeof published !== 'boolean' ||
    !Array.isArray(others) ||
    others.length > 50 ||
    (request.draft.kind === 'note' && others.length > 0) ||
    (threadId === null
      ? thread !== null
      : !thread ||
        thread.id !== threadId ||
        !timestamp(thread.updatedAt) ||
        !['page', 'edgeless'].includes(thread.mode))
  )
    throw unavailable();
  const ids = new Set([target.id, actor]);
  const additional = others.map(value => {
    const row = identity(value);
    if (ids.has(row.id)) throw unavailable();
    ids.add(row.id);
    return row;
  });
  const replyTo = thread
    ? { id: thread.id, author: identity(thread.author) }
    : null;
  if (
    previous &&
    (published !== previous.published ||
      stableText([replaced ?? null, recipient, others, thread]) !==
        stableText([
          previous.replaced ?? null,
          previous.recipient,
          previous.others,
          previous.thread,
        ]))
  )
    throw stale();
  return {
    recipient: target,
    replaced,
    others: additional,
    thread: replyTo,
    published,
  };
}

export function mentionsAPI(context: AccessContext, confirm?: ConfirmChange) {
  const {
    host: { binding },
    entry,
  } = context;
  async function send(
    ws: WorkspaceInfo,
    id: string,
    kind: 'note' | 'comment' | 'update',
    input: Note | Comment | Update,
    options?: Options
  ) {
    checkId(ws, id);
    const replacement = kind === 'update' ? update.safeParse(input) : null;
    const parsed =
      replacement ?? (kind === 'note' ? note : comment).safeParse(input);
    if (!parsed.success)
      throw new PluginError(
        'invalid',
        'Expected a member and a valid mention position'
      );
    const proposed = parsed.data;
    const placing = 'blockId' in proposed;
    const replace = replacement?.success
      ? replacement.data.expectedMention
      : undefined;
    const text = placing ? proposed.expectedText : proposed.text;
    const { memberId, offset } = proposed;
    if (offset > text.length || /[\uDC00-\uDFFF]/.test(text[offset] ?? ''))
      throw new PluginError('invalid', 'Invalid mention position');
    if (replace && (replace.member === memberId || text[offset] !== ' '))
      throw new PluginError(
        'invalid',
        'Expected a different member and an existing mention'
      );
    const end = new AbortController();
    const offline = () =>
      end.abort(new PluginError('offline', 'Reconnect to review a mention'));
    const session = openAccess(
      context,
      ws,
      replace
        ? ['mentions.notify', 'members.read', 'workspace.write', 'notes.read']
        : placing
          ? ['mentions.notify', 'members.read', 'workspace.write']
          : [
              'mentions.notify',
              'members.read',
              'comments.read',
              'comments.write',
            ],
      options?.signal
        ? AbortSignal.any([options.signal, end.signal])
        : end.signal
    );
    let stop: (() => void) | undefined;
    let watch: Awaited<ReturnType<typeof reviewedNote>> | undefined;
    let release: (() => void) | undefined;
    try {
      const actor = session.account?.id;
      if (!actor || memberId === actor) throw denied();
      const { access } = session.core;
      const response = await confirmedChange(
        context,
        session,
        confirm,
        async () => {
          globalThis.addEventListener?.('offline', offline);
          await session.request(
            () =>
              new Promise<void>(ready => {
                stop = access.watchAccess(
                  'workspace.members.changed',
                  () => end.abort(stale()),
                  () => end.abort(denied()),
                  { ready, offline }
                );
              })
          );
          const bound = binding.bindDocument(ws, id, entry.lifetime);
          if (!bound) throw new PluginError('not_found', 'Note unavailable');
          release = bound.use(true);
          await session.request(signal => bound.waitForLoad(signal));
          const doc = bound.document.spaceDoc;
          if (
            placing &&
            !(await session.request(signal =>
              waitForContent(signal, session.workspace, id, doc)
            ))
          )
            throw new PluginError(
              'not_downloaded',
              'Download the note before adding a mention'
            );
          const target = (watch = await reviewedNote(context, session, id));
          if (target.doc.trashedAt !== undefined) throw stale();
          const validate = () => {
            bound.validate();
            target.validate();
            if (placing) {
              if (binding.readOnly && binding.activeDocId === id)
                throw new PluginError('read_only', 'This note is read only');
              const block = doc
                .getMap<Y.Map<unknown>>('blocks')
                .get(proposed.blockId);
              const current = block?.get('prop:text');
              if (
                !block ||
                !(current instanceof Y.Text) ||
                current.toString() !== text ||
                current.length !== text.length
              )
                throw stale();
              if (replace) {
                let position = 0;
                let found = false;
                for (const { insert, attributes } of current.toDelta()) {
                  if (typeof insert !== 'string') throw stale();
                  if (position === offset) {
                    if (
                      insert !== ' ' ||
                      !attributes?.mention ||
                      ['reference', 'latex', 'footnote'].some(
                        key => key in attributes
                      ) ||
                      stableText(attributes.mention) !== stableText(replace)
                    )
                      throw stale();
                    found = true;
                    break;
                  }
                  position += insert.length;
                  if (position > offset) break;
                }
                if (!found) throw stale();
              }
              if (
                !['affine:paragraph', 'affine:list'].includes(
                  String(block.get('sys:flavour'))
                )
              )
                throw new PluginError(
                  'invalid',
                  'Expected a paragraph or list item'
                );
            }
          };
          validate();
          let draft: MentionRequest['draft'];
          if (placing) {
            draft = {
              kind: 'note',
              blockId: proposed.blockId,
              offset,
              text,
              mode: proposed.mode ?? 'page',
              ...(replace ? { replace } : {}),
            };
          } else {
            const lines = message(proposed);
            const { snapshot } = await session.request(() =>
              session.core.comments.content(lines)
            );
            checkCommentSize(snapshot);
            draft = {
              kind: 'comment',
              threadId: proposed.threadId ?? null,
              snapshot,
            };
          }
          const request: MentionRequest = {
            memberId,
            docTitle: target.doc.title,
            draft,
            requestId: crypto.randomUUID(),
          };
          const review = async (previous?: MentionReview) => {
            validate();
            const response = result<{
              review: MentionReview;
              sharedTitle: string | null;
            }>(
              await session.request(signal =>
                access.reviewMention(id, request, signal)
              )
            );
            validate();
            const current = checkReview(session, target, response, previous);
            const audience = validateAudience(
              current,
              request,
              actor,
              previous
            );
            return { current: structuredClone(current), audience };
          };
          const { current: first, audience } = await review();
          const before = Array.from(text.slice(0, offset));
          const after = Array.from(text.slice(offset + (replace ? 1 : 0)));
          const excerpt = {
            before:
              placing && before.length > 140
                ? '…' + before.slice(-140).join('')
                : before.join(''),
            after:
              placing && after.length > 140
                ? after.slice(0, 140).join('') + '…'
                : after.join(''),
          };
          return {
            proposal: {
              kind: 'mention',
              doc: { id, title: target.doc.title },
              ...audience,
              blockId: placing ? proposed.blockId : null,
              excerpt,
            },
            authorize: async () => {
              await review(first);
            },
            commit: async () => {
              validate();
              const saved = scoped(
                session,
                result(
                  await session.request(signal =>
                    access.applyMention(first, signal)
                  )
                )
              );
              if (saved.docId !== id) throw unavailable();
              if (saved.status === 'inserted' || saved.status === 'updated') {
                if (
                  !placing ||
                  saved.status !== (replace ? 'updated' : 'inserted') ||
                  !timestamp(saved.updatedAt) ||
                  saved.updatedAt <= first.revision.updatedAt
                )
                  throw unavailable();
                return saved.status === 'updated'
                  ? { status: 'updated' as const, updatedAt: saved.updatedAt }
                  : { status: 'inserted' as const, updatedAt: saved.updatedAt };
              }
              if (
                saved.status !== 'posted' ||
                placing ||
                saved.id !== request.requestId ||
                saved.threadId !== (proposed.threadId ?? saved.id)
              )
                throw unavailable();
              return {
                status: saved.status,
                id: saved.id,
                threadId: saved.threadId,
              };
            },
          };
        }
      );
      return response === 'cancelled'
        ? { status: 'cancelled' as const }
        : response;
    } finally {
      globalThis.removeEventListener?.('offline', offline);
      stop?.();
      release?.();
      watch?.dispose();
      session.dispose();
    }
  }
  return {
    requestInsert: async (
      ws: WorkspaceInfo,
      id: string,
      input: Note,
      options?: Options
    ) => {
      const result = await send(ws, id, 'note', input, options);
      if (result.status === 'posted' || result.status === 'updated')
        throw unavailable();
      return result;
    },
    requestUpdate: async (
      ws: WorkspaceInfo,
      id: string,
      input: Update,
      options?: Options
    ) => {
      const result = await send(ws, id, 'update', input, options);
      if (result.status === 'posted' || result.status === 'inserted')
        throw unavailable();
      return result;
    },
    requestComment: async (
      ws: WorkspaceInfo,
      id: string,
      input: Comment,
      options?: Options
    ) => {
      const result = await send(ws, id, 'comment', input, options);
      if (result.status === 'inserted' || result.status === 'updated')
        throw unavailable();
      return result;
    },
  };
}
