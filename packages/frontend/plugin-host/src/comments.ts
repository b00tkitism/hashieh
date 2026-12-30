import * as Y from 'yjs';

import type {
  DocComment,
  DocCommentReply,
} from '../../core/src/modules/comment/types';
import {
  type AccessContext,
  type AccessSession,
  openAccess,
  readAccess,
} from './access-session';
import { range as checkRange } from './block-access';
import {
  checkCommentSize,
  type CommentBody,
  commentContent,
  commentLines,
  type CommentText,
} from './comment-content';
import { commentDetails } from './comment-details';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { PluginError } from './errors';
import { Signal } from './lifetime';
import {
  type CoreOrganisation,
  remoteError,
  waitFor,
} from './organisation-shared';
import { person, type User } from './people';
import { waitForContent } from './read-blocks';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

/** Where a comment is marked in the note. */
export type CommentAnchor = {
  blockId: string;
  /** Of the marked text. Neither is set for a whole block or element. */
  start?: number;
  length?: number;
  /** An element on the canvas. `blockId` is the canvas. */
  elementId?: string;
};
export type CommentReply = {
  id: string;
  kind: 'comment' | 'reply';
  threadId: string;
  body: CommentBody;
  author: User;
  createdAt: number;
  updatedAt: number;
  text: string;
  /** IDs of the users who are mentioned. */
  mentions: string[];
};
export type Comment = CommentReply & {
  resolved: boolean;
  /** The text that was marked when the comment was made. */
  quote?: string;
  /** Empty if the marked content was deleted, or nothing was marked. */
  anchors: CommentAnchor[];
  replies: CommentReply[];
};
export type NewComment = {
  text: CommentText;
  anchors?: CommentAnchor[];
  elementId?: string;
  blockId?: string;
  start?: number;
  length?: number;
};

const prefix = 'comment-';
// One page has 100. More would keep a plugin waiting for a very long time.
const mostPages = 100;
// The waits before an ended subscription is made again. Each is twice the last.
const firstRetry = 1000;
const longestRetry = 5 * 60_000;

// The app's mark for a change that the models of open editors must take over.
const force = { force: true };

const written = new WeakMap<CoreOrganisation, Signal<string>>();
/** Notes whose comments a plugin of this page has changed. */
function writtenBy(core: CoreOrganisation) {
  let signal = written.get(core);
  if (!signal) {
    signal = new Signal();
    written.set(core, signal);
  }
  return signal;
}

type Block = Y.Map<unknown>;
const blocksOf = (doc: Y.Doc) => doc.getMap<Block>('blocks');
const keysOf = (value: unknown) =>
  value instanceof Y.Map
    ? [...value.keys()]
    : value && typeof value === 'object'
      ? Object.keys(value)
      : [];
const elementsOf = (block: Block) => {
  const boxed = block.get('prop:elements');
  const value = boxed instanceof Y.Map ? boxed.get('value') : undefined;
  return value instanceof Y.Map ? [...(value as Y.Map<Block>)] : [];
};

// A block with flat data, such as a table, has one key for each mark.
const flatKey = 'prop:comments.';
const blockMarks = (block: Block) => [
  ...keysOf(block.get('prop:comments')),
  ...[...block.keys()].flatMap(key =>
    key.startsWith(flatKey) ? key.slice(flatKey.length) : []
  ),
];

/** Keep, grey out or remove the mark of a whole block. */
function markBlock(block: Block, id: string, value: boolean | null) {
  const comments = block.get('prop:comments');
  if (comments instanceof Y.Map && comments.has(id)) {
    if (value === null) {
      comments.delete(id);
    } else {
      comments.set(id, value);
    }
  }
  if (block.has(flatKey + id)) {
    if (value === null) {
      block.delete(flatKey + id);
    } else {
      block.set(flatKey + id, value);
    }
  }
}

/** The app stores these as a plain object, which only a new one changes. */
function markElement(element: Block, id: string, value: boolean | null) {
  const comments = element.get('comments');
  if (comments instanceof Y.Map) {
    if (value === null) {
      comments.delete(id);
    } else {
      comments.set(id, value);
    }
    return;
  }
  const next = { ...(comments as Record<string, boolean> | undefined) };
  if (value === null) {
    delete next[id];
  } else {
    next[id] = value;
  }
  element.set('comments', next);
}

type Op = { insert: string; attributes?: Record<string, unknown> };

/** Where each comment is marked. Resolved ones keep their marks. */
function anchorsOf(doc: Y.Doc) {
  const anchors = new Map<string, CommentAnchor[]>();
  const add = (id: string, anchor: CommentAnchor) => {
    const list = anchors.get(id);
    if (list) {
      list.push(anchor);
    } else {
      anchors.set(id, [anchor]);
    }
  };
  for (const [blockId, block] of blocksOf(doc)) {
    const text = block.get('prop:text');
    if (text instanceof Y.Text) {
      const open = new Map<
        string,
        Required<Omit<CommentAnchor, 'elementId'>>
      >();
      let index = 0;
      for (const { insert, attributes } of text.toDelta() as Op[]) {
        const length = typeof insert === 'string' ? insert.length : 1;
        for (const key of Object.keys(attributes ?? {})) {
          if (!key.startsWith(prefix) || attributes?.[key] === null) {
            continue;
          }
          const id = key.slice(prefix.length);
          const before = open.get(id);
          if (before && before.start + before.length === index) {
            before.length += length;
          } else {
            const anchor = { blockId, start: index, length };
            open.set(id, anchor);
            add(id, anchor);
          }
        }
        index += length;
      }
    }
    blockMarks(block).forEach(id => add(id, { blockId }));
    for (const [elementId, element] of elementsOf(block)) {
      keysOf(element.get('comments')).forEach(id =>
        add(id, { blockId, elementId })
      );
    }
  }
  return anchors;
}

/** Keep, grey out or remove the marks of a comment, as the editor does. */
function mark(doc: Y.Doc, id: string, value: boolean | null) {
  const anchors = anchorsOf(doc).get(id) ?? [];
  for (const { blockId, start, length, elementId } of anchors) {
    const block = blocksOf(doc).get(blockId);
    if (!block) {
      continue;
    }
    if (start !== undefined && length !== undefined) {
      const text = block.get('prop:text') as Y.Text;
      text.format(start, length, { [prefix + id]: value });
      continue;
    }
    if (!elementId) {
      markBlock(block, id, value);
      continue;
    }
    const element = elementsOf(block).find(([key]) => key === elementId)?.[1];
    if (element) {
      markElement(element, id, value);
    }
  }
}

export type CommentChange = {
  type: 'created' | 'replied' | 'edited' | 'removed' | 'resolved' | 'reopened';
  id: string;
  threadId: string;
};
function inventory(comments: DocComment[]) {
  const values = new Map<
    string,
    { key: string; threadId: string; resolved?: boolean }
  >();
  for (const thread of comments)
    for (const item of [thread, ...(thread.replies ?? [])]) {
      values.set(item.id, {
        // Compare private content, even when two edits project to the same
        // text. This includes attachments but excludes user profile changes.
        key: JSON.stringify(item.content ?? null),
        threadId: thread.id,
        ...('resolved' in item && { resolved: thread.resolved }),
      });
    }
  return values;
}

/** One diff per delivered snapshot. Coalesced changes see the latest state.
 * Reconnecting, moving marks or updating a profile creates no false replies. */
function changes(
  previous: ReturnType<typeof inventory> | undefined,
  next: ReturnType<typeof inventory>
) {
  const events: CommentChange[] = [];
  if (previous) {
    for (const [id, { key, threadId, resolved }] of next) {
      const prior = previous.get(id);
      if (!prior)
        events.push({
          type: id === threadId ? 'created' : 'replied',
          id,
          threadId,
        });
      else {
        if (prior.key !== key) events.push({ type: 'edited', id, threadId });
        if (prior.resolved !== resolved)
          events.push({
            type: resolved ? 'resolved' : 'reopened',
            id,
            threadId,
          });
      }
    }
    for (const [id, { threadId }] of previous)
      if (!next.has(id)) events.push({ type: 'removed', id, threadId });
  }
  return events;
}

function replyValue(reply: DocCommentReply | DocComment): CommentReply {
  return {
    id: reply.id,
    author: person({
      id: reply.user.id,
      name: reply.user.name ?? '',
      avatarUrl: reply.user.avatarUrl ?? undefined,
    }),
    createdAt: reply.createdAt,
    updatedAt: reply.updatedAt,
    kind: 'commentId' in reply ? 'reply' : 'comment',
    threadId: 'commentId' in reply ? reply.commentId : reply.id,
    ...commentContent(reply.content?.snapshot?.blocks),
    mentions: [...reply.mentions],
  };
}

function commentValue(
  comment: DocComment,
  anchors: ReadonlyMap<string, CommentAnchor[]>
): Comment {
  const quote = comment.content?.preview;
  return {
    ...replyValue(comment),
    resolved: comment.resolved,
    ...(quote && { quote }),
    anchors: (anchors.get(comment.id) ?? []).map(anchor => ({ ...anchor })),
    replies: (comment.replies ?? []).map(replyValue),
  };
}

function requestedAnchors({
  blockId,
  elementId,
  start,
  length,
  anchors,
}: NewComment) {
  const single =
    blockId !== undefined ||
    elementId !== undefined ||
    start !== undefined ||
    length !== undefined;
  const fail = () =>
    new PluginError(
      'invalid',
      'Expected 1 to 32 non-overlapping comment anchors'
    );
  if (
    anchors !== undefined &&
    (single ||
      !Array.isArray(anchors) ||
      anchors.length < 1 ||
      anchors.length > 32)
  )
    throw fail();
  const items: Partial<CommentAnchor>[] =
    anchors ?? (single ? [{ blockId, elementId, start, length }] : []);
  const ranges = new Map<string, { start: number; end: number }[]>();
  return Array.from(items, input => {
    if (!input || !validId(input.blockId)) throw fail();
    const { blockId, elementId, start, length } = input;
    if (
      elementId !== undefined &&
      (!validId(elementId) || start !== undefined || length !== undefined)
    )
      throw fail();
    const key = blockId + '/' + (elementId ?? '');
    const before = ranges.get(key) ?? [];
    const from = start ?? 0;
    const end = length === undefined ? Infinity : from + length;
    if (
      (start !== undefined && !Number.isSafeInteger(start)) ||
      (length !== undefined && !Number.isSafeInteger(length)) ||
      from < 0 ||
      end <= from ||
      before.some(range => range.start < end && range.end > from)
    )
      throw fail();
    before.push({ start: from, end });
    ranges.set(key, before);
    return { blockId, elementId, start, length };
  });
}

type CallOptions = { signal?: AbortSignal };

export function commentsAPI(
  context: DataContext,
  collaboration: AccessContext
) {
  const { binding, lifetime, check, id: plugin } = context;

  /**
   * The note's own content, which holds the marks. A note that only the list
   * knows looks empty, as if everything that was marked had been deleted.
   */
  async function content(
    ws: WorkspaceInfo,
    docId: string,
    signal?: AbortSignal
  ) {
    const bound = binding.bindDocument(ws, docId, lifetime);
    if (!bound) {
      throw new PluginError('not_found', `Unknown document ${docId}`);
    }
    // Also if a plugin has loaded it, which would free it again.
    bound.document.load();
    await waitFor(context, inner => bound.waitForLoad(inner), signal);
    const { workspace, document } = bound;
    const { spaceDoc } = document;
    const here = await waitFor(
      context,
      inner => waitForContent(inner, workspace, docId, spaceDoc),
      signal
    );
    if (!here) {
      throw new PluginError(
        'not_downloaded',
        'This note is not on this device yet'
      );
    }
    bound.validate();
    return spaceDoc;
  }

  async function fetch(session: AccessSession, docId: string) {
    const all: DocComment[] = [];
    const cursors = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page <= mostPages; page++) {
      assertNote(session, docId);
      const result = await session.request(() =>
        session.core.comments.list(docId, after)
      );
      assertNote(session, docId);
      // The server can return one final empty page. Never treat a partial
      // list as a full snapshot or report old threads as removed.
      if (page === mostPages && result.comments.length) break;
      all.push(...result.comments);
      if (!result.hasNextPage) return all;
      if (!result.endCursor || cursors.has(result.endCursor))
        throw new PluginError('unavailable', 'Comment cursor did not advance');
      after = result.endCursor;
      cursors.add(after);
    }
    throw new PluginError('limit', 'Use comments.page for larger discussions');
  }

  /** A note without comments has no marks to look for. */
  async function anchorsFor(
    ws: WorkspaceInfo,
    docId: string,
    comments: DocComment[],
    signal?: AbortSignal
  ) {
    return comments.length
      ? anchorsOf(await content(ws, docId, signal))
      : new Map<string, CommentAnchor[]>();
  }

  /** Undefined while the server has not said. */
  const mayEdit = async (ws: WorkspaceInfo, docId: string) => {
    const workspace = binding.require(ws);
    if (binding.activeDocId === docId && binding.readOnly) {
      return false;
    }
    return binding.permission
      ? ((await binding.permission(workspace, 'Doc_Update', docId)) as
          | boolean
          | undefined)
      : binding.canWriteWorkspace;
  };

  /** Change marks in the note, outside the Undo of the user, as the app does. */
  function edit(docId: string, doc: Y.Doc, change: () => void) {
    const release = binding.attribute([docId], plugin);
    try {
      doc.transact(change, force);
    } finally {
      release();
    }
  }

  /** Marks follow the server if this account may edit the note. */
  async function follow(
    session: AccessSession,
    ws: WorkspaceInfo,
    docId: string,
    id: string,
    value: boolean | null
  ) {
    try {
      const doc = await content(ws, docId, session.signal);
      if (
        anchorsOf(doc).has(id) &&
        (await session.request(() => mayEdit(ws, docId)))
      ) {
        assertNote(session, docId);
        edit(docId, doc, () => mark(doc, id, value));
      }
    } catch (error) {
      // The comment is changed. Editors that show the note mark it themselves.
      lifetime.report('comments.marks', error);
    }
  }

  /**
   * What a new comment marks. The ends of a range stay with their words if
   * the text changes while the server answers.
   */
  function selection(
    core: CoreOrganisation,
    doc: Y.Doc,
    { blockId, start, length, elementId }: CommentAnchor
  ) {
    const block = blockId ? blocksOf(doc).get(blockId) : undefined;
    if (!blockId || !block) {
      throw new PluginError('not_found', `Unknown block ${blockId}`);
    }
    if (elementId) {
      if (block.get('sys:flavour') !== 'affine:surface')
        throw new PluginError('invalid', 'Expected a canvas');
      const element = elementsOf(block).find(([key]) => key === elementId)?.[1];
      if (!(element instanceof Y.Map) || element.get('id') !== elementId)
        throw new PluginError('not_found', 'Unknown canvas element');
      return { block, blockId, elementId, element };
    }
    const text = block.get('prop:text');
    if (!(text instanceof Y.Text) || text.length === 0) {
      if (start !== undefined || length !== undefined) {
        throw new PluginError('invalid', 'This block has no text to mark');
      }
      const flat = core.comments.flat(String(block.get('sys:flavour')));
      // The wrong kind of mark would keep the app from opening the block.
      if (flat === undefined) {
        throw new PluginError('invalid', 'This block cannot be marked');
      }
      return { block, blockId, flat };
    }
    const from = start ?? 0;
    const size = length ?? text.length - from;
    checkRange(text, from, size);
    if (size === 0) {
      throw new PluginError('invalid', 'The range is not in the text');
    }
    return {
      block,
      blockId,
      range: {
        text,
        start: Y.createRelativePositionFromTypeIndex(text, from),
        end: Y.createRelativePositionFromTypeIndex(text, from + size, -1),
      },
      quote: text.toString().slice(from, from + size),
    };
  }

  /** Nothing is marked if the block or the words are gone by now. */
  function markNew(
    doc: Y.Doc,
    {
      block: original,
      blockId,
      flat,
      range,
      elementId,
      element,
    }: ReturnType<typeof selection>,
    id: string
  ) {
    const block = blocksOf(doc).get(blockId);
    if (!block || original !== block) {
      return;
    }
    if (elementId && element) {
      if (
        elementsOf(block).some(
          ([key, current]) => key === elementId && current === element
        )
      )
        markElement(element, id, true);
      return;
    }
    if (range) {
      const from = Y.createAbsolutePositionFromRelativePosition(
        range.start,
        doc
      );
      const to = Y.createAbsolutePositionFromRelativePosition(range.end, doc);
      if (
        block.get('prop:text') === range.text &&
        from?.type === range.text &&
        to?.type === range.text &&
        to.index > from.index
      ) {
        range.text.format(from.index, to.index - from.index, {
          [prefix + id]: true,
        });
      }
      return;
    }
    const comments = block.get('prop:comments');
    if (flat) {
      block.set(flatKey + id, true);
    } else if (comments instanceof Y.Map) {
      comments.set(id, true);
    } else {
      block.set('prop:comments', new Y.Map([[id, true]]));
    }
  }

  const {
    find,
    check: assertNote,
    ...details
  } = commentDetails(
    collaboration,
    async (ws, docId, signal) => anchorsOf(await content(ws, docId, signal)),
    (session, docId) => writtenBy(session.core).emit(docId)
  );
  return {
    ...details,
    async list(ws: WorkspaceInfo, docId: string, { signal }: CallOptions = {}) {
      return readAccess(
        collaboration,
        ws,
        ['comments.read'],
        signal,
        async session => {
          const comments = await fetch(session, docId);
          const anchors = await anchorsFor(ws, docId, comments, session.signal);
          assertNote(session, docId);
          return comments.map(comment => commentValue(comment, anchors));
        }
      );
    },
    watch(
      ws: WorkspaceInfo,
      docId: string,
      callback: (comments: Comment[], changes: CommentChange[]) => void,
      onError?: (error: PluginError) => void
    ) {
      const stop = new AbortController();
      const opened = openAccess(
        collaboration,
        ws,
        ['comments.read'],
        stop.signal
      );
      try {
        assertNote(opened, docId);
      } catch (error) {
        opened.dispose();
        throw error;
      }
      const notify = lifetime.timed('event:comments', callback);
      let active = true;
      let running = false;
      // What to do next: ask the server, or only look for the marks again.
      let stale = false;
      let permissionVersion = 0;
      let moved = false;
      let comments: DocComment[] | undefined;
      let last: string | undefined;
      let previous: ReturnType<typeof inventory> | undefined;
      const failed = (error: unknown) => {
        if (!active || lifetime.disposed) {
          return;
        }
        const known = remoteError(error);
        if (onError) {
          onError(known);
        } else {
          lifetime.report('event:comments', known);
        }
      };
      const emit = async (list: DocComment[], version: number) => {
        const anchors = await anchorsFor(ws, docId, list, opened.signal);
        // The right to read can end while the server answers.
        assertNote(opened, docId);
        if (!active || version !== permissionVersion) return;
        const values = list.map(comment => commentValue(comment, anchors));
        const key = JSON.stringify(values);
        const current = inventory(list);
        const events = changes(previous, current);
        previous = current;
        if (key !== last || events.length) {
          last = key;
          notify(values, events);
        }
      };
      // One at a time, and one more for what changed meanwhile.
      const run = () => {
        if (running || !active) {
          return;
        }
        running = true;
        (async () => {
          while (active && (stale || (moved && comments))) {
            const asking = stale;
            const version = permissionVersion;
            stale = moved = false;
            try {
              if (asking) {
                comments = undefined;
                comments = await fetch(opened, docId);
              }
              if (comments) {
                await emit(comments, version);
              }
            } catch (error) {
              failed(error);
            }
          }
        })()
          .catch(failed)
          .finally(() => {
            running = false;
            if (stale || (moved && comments)) run();
          });
      };
      const pull = () => {
        stale = true;
        run();
      };
      // A subscription that the server refuses, or that the app shuts down,
      // hears nothing more. It takes a new one.
      let unsubscribe: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      let delay = firstRetry;
      let deaf = false;
      const listen = () => {
        if (!active || unsubscribe) {
          return;
        }
        clearTimeout(retry);
        let ended = false;
        const end = (error?: unknown) => {
          if (ended || !active) {
            return;
          }
          ended = true;
          unsubscribe?.();
          unsubscribe = undefined;
          retry = setTimeout(listen, delay);
          delay = Math.min(delay * 2, longestRetry);
          // Once for each time it stops hearing, not for every attempt.
          if (error !== undefined && !deaf) {
            deaf = true;
            failed(error);
          }
        };
        const stop = opened.core.comments.subscribe(
          docId,
          () => {
            delay = firstRetry;
            deaf = false;
            pull();
          },
          end,
          () => end()
        );
        if (ended) {
          stop();
        } else {
          unsubscribe = stop;
        }
      };
      const refresh = () => {
        listen();
        pull();
      };
      const stops = [
        writtenBy(opened.core).subscribe(changed => {
          if (changed === docId) {
            refresh();
          }
        }),
        // Edits move and remove the marks, and every key press is one.
        binding.changes.subscribe(change => {
          if (change.docId === docId) {
            moved = true;
            run();
          }
        }),
        binding.accessChanged.subscribe(() => {
          permissionVersion++;
          comments = undefined;
          refresh();
        }),
      ];
      binding.watchStorage(opened.workspace);
      const subscription = lifetime.add(() => {
        active = false;
        opened.signal.removeEventListener('abort', subscription.dispose);
        stop.abort();
        opened.dispose();
        comments = previous = last = undefined;
        clearTimeout(retry);
        unsubscribe?.();
        stops.forEach(stop => stop());
      }, 'event:comments');
      opened.signal.addEventListener('abort', subscription.dispose, {
        once: true,
      });
      if (opened.signal.aborted) subscription.dispose();
      else refresh();
      return subscription;
    },
    async create(
      ws: WorkspaceInfo,
      docId: string,
      input: NewComment,
      { signal }: CallOptions = {}
    ): Promise<Comment> {
      check('comments.write');
      const lines = commentLines(input?.text);
      const anchors = requestedAnchors(input);
      return readAccess(
        collaboration,
        ws,
        anchors.length
          ? ['comments.write', 'workspace.write']
          : ['comments.write'],
        signal,
        async session => {
          assertNote(session, docId);
          const { core, workspace } = session;
          let target:
            | { doc: Y.Doc; marked: ReturnType<typeof selection>[] }
            | undefined;
          if (anchors.length) {
            const doc = await content(ws, docId, session.signal);
            const marked = anchors.map(anchor => selection(core, doc, anchor));
            if (
              marked.reduce((sum, part) => sum + (part.quote?.length ?? 0), 0) >
              10000
            )
              throw new PluginError(
                'limit',
                'A comment cannot quote more than 10,000 characters'
              );
            target = { doc, marked };
            const allowed = await session.request(() => mayEdit(ws, docId));
            if (allowed === undefined) {
              throw new PluginError(
                'offline',
                'The server has not said yet whether this note may be changed'
              );
            }
            if (!allowed) {
              throw new PluginError(
                'permission_denied',
                'Marking text changes the note, which this account may not do'
              );
            }
          }
          const body = await session.request(() =>
            core.comments.content(
              lines,
              target?.marked
                .flatMap(part => (part.quote ? [part.quote] : []))
                .join('\n'),
              target?.marked.some(part => part.elementId)
                ? 'edgeless'
                : undefined
            )
          );
          checkCommentSize(body.snapshot);
          assertNote(session, docId);
          const created = await session.request(() =>
            core.comments.create(docId, body)
          );
          assertNote(session, docId);
          if (target && binding.hasDocument(docId)) {
            const { doc, marked } = target;
            try {
              if (await session.request(() => mayEdit(ws, docId))) {
                assertNote(session, docId);
                edit(docId, doc, () =>
                  marked.forEach(part => markNew(doc, part, created.id))
                );
              }
            } catch (error) {
              // The comment exists. It just marks nothing.
              lifetime.report('comments.marks', error);
            }
          }
          const made = commentValue(
            created,
            target ? anchorsOf(target.doc) : new Map()
          );
          writtenBy(core).emit(docId);
          if (made.anchors.length) {
            await whenSaved(context, workspace, [docId]);
          }
          return made;
        }
      );
    },
    async reply(
      ws: WorkspaceInfo,
      docId: string,
      commentId: string,
      text: CommentText,
      { signal }: CallOptions = {}
    ): Promise<CommentReply> {
      return readAccess(
        collaboration,
        ws,
        ['comments.write'],
        signal,
        async session => {
          const lines = commentLines(text);
          const { kind } = await find(session, docId, commentId);
          if (kind === 'reply')
            throw new PluginError(
              'invalid',
              'Reply to the comment, not to a reply'
            );
          const body = await session.request(() =>
            session.core.comments.content(lines)
          );
          checkCommentSize(body.snapshot);
          assertNote(session, docId);
          const made = await session.request(() =>
            session.core.comments.reply(docId, commentId, body)
          );
          assertNote(session, docId);
          writtenBy(session.core).emit(docId);
          return replyValue(made);
        }
      );
    },
    async resolve(
      ws: WorkspaceInfo,
      docId: string,
      commentId: string,
      resolved = true,
      { signal }: CallOptions = {}
    ) {
      return readAccess(
        collaboration,
        ws,
        ['comments.write'],
        signal,
        async session => {
          const { kind } = await find(session, docId, commentId);
          if (kind === 'reply')
            throw new PluginError('invalid', 'Only a comment can be resolved');
          await content(ws, docId, session.signal);
          assertNote(session, docId);
          await session.request(() =>
            session.core.comments.resolve(docId, commentId, resolved)
          );
          writtenBy(session.core).emit(docId);
          await follow(session, ws, docId, commentId, !resolved);
        }
      );
    },
    /** Remove a reply, or a comment with its replies. */
    async remove(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      { signal }: CallOptions = {}
    ) {
      return readAccess(
        collaboration,
        ws,
        ['comments.write'],
        signal,
        async session => {
          const { kind } = await find(session, docId, id);
          if (kind === 'comment') await content(ws, docId, session.signal);
          assertNote(session, docId);
          const { comments } = session.core;
          await session.request<void | boolean>(() =>
            kind === 'reply'
              ? comments.removeReply(docId, id)
              : comments.remove(docId, id)
          );
          writtenBy(session.core).emit(docId);
          if (kind === 'comment') await follow(session, ws, docId, id, null);
        }
      );
    },
  };
}
