import * as Y from 'yjs';

import type {
  DocComment,
  DocCommentReply,
} from '../../core/src/modules/comment/types';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { PluginError } from './errors';
import { abortable, Signal } from './lifetime';
import {
  type CoreOrganisation,
  organisation,
  remoteError,
  waitFor,
} from './organisation-shared';
import { person, type User } from './people';
import { assertReadable, callSignal } from './read-permission';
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
  text: string;
  blockId?: string;
  start?: number;
  length?: number;
};

const prefix = 'comment-';
const mostText = 10_000;
// One page has 100. More would keep a plugin waiting for a very long time.
const mostPages = 100;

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
    keysOf(block.get('prop:comments')).forEach(id => add(id, { blockId }));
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
    const owner = elementId
      ? elementsOf(block).find(([key]) => key === elementId)?.[1]
      : block;
    const comments = owner?.get(elementId ? 'comments' : 'prop:comments');
    if (comments instanceof Y.Map) {
      if (value === null) {
        comments.delete(id);
      } else {
        comments.set(id, value);
      }
    }
  }
}

const snapshotText = (value: unknown): Op[] => {
  const text = value as { delta?: Op[] } | undefined;
  return Array.isArray(text?.delta) ? text.delta : [];
};

type Snapshot = {
  flavour?: string;
  props?: { text?: unknown };
  children?: Snapshot[];
};

/** The words of a comment, one line for each block. */
function textOf(block: Snapshot | undefined): string {
  const lines: string[] = [];
  const visit = (block: Snapshot) => {
    const ops = snapshotText(block.props?.text);
    if (block.flavour === 'affine:paragraph' || ops.length) {
      lines.push(ops.map(({ insert }) => insert).join(''));
    }
    block.children?.forEach(visit);
  };
  if (block) {
    visit(block);
  }
  return lines.join('\n').trimEnd();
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
    text: textOf(reply.content?.snapshot.blocks as Snapshot | undefined),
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

function checkText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text.trim() || text.length > mostText) {
    throw new PluginError(
      'invalid',
      `A comment needs a text of 1 to ${mostText} signs`
    );
  }
}

type CallOptions = { signal?: AbortSignal };

export function commentsAPI(context: DataContext) {
  const { binding, lifetime, check, id: plugin } = context;

  function open(ws: WorkspaceInfo, docId: string, capability: string) {
    check(capability);
    const workspace = binding.require(ws);
    const core = organisation(context, workspace);
    if (core.local || workspace.openOptions?.isSharedMode) {
      throw new PluginError(
        'unavailable',
        'Comments need a workspace on a server'
      );
    }
    if (!binding.hasDocument(docId)) {
      throw new PluginError('not_found', `Unknown document ${docId}`);
    }
    assertReadable(binding, workspace, docId);
    return { core, workspace };
  }

  /** A request to the server, with its errors as plugin errors. */
  const ask = <T>(work: () => Promise<T>, signal?: AbortSignal) =>
    waitFor(
      context,
      async () => {
        try {
          return await work();
        } catch (error) {
          throw remoteError(error);
        }
      },
      signal
    );

  /** The note's own content, which holds the marks. */
  async function content(
    ws: WorkspaceInfo,
    docId: string,
    signal?: AbortSignal
  ) {
    const bound = binding.bindDocument(ws, docId, lifetime);
    if (!bound) {
      throw new PluginError('not_found', `Unknown document ${docId}`);
    }
    if (!bound.document.loaded) {
      bound.document.load();
    }
    await waitFor(context, inner => bound.waitForLoad(inner), signal);
    return bound.document.spaceDoc;
  }

  async function fetch(
    { core }: ReturnType<typeof open>,
    docId: string,
    signal?: AbortSignal
  ) {
    const all: DocComment[] = [];
    let after: string | undefined;
    for (let page = 0; page < mostPages; page++) {
      const result = await ask(() => core.comments.list(docId, after), signal);
      all.push(...result.comments);
      if (!result.hasNextPage) {
        break;
      }
      after = result.endCursor;
    }
    return all;
  }

  async function read(ws: WorkspaceInfo, docId: string, signal?: AbortSignal) {
    const opened = open(ws, docId, 'comments.read');
    const comments = await fetch(opened, docId, signal);
    const anchors = anchorsOf(await content(ws, docId, signal));
    // The right to read can end while the server answers.
    open(ws, docId, 'comments.read');
    return comments.map(comment => commentValue(comment, anchors));
  }

  /** The comment or reply of this note, so that no other can be changed. */
  async function find(
    opened: ReturnType<typeof open>,
    docId: string,
    id: string,
    signal?: AbortSignal
  ) {
    for (const comment of await fetch(opened, docId, signal)) {
      if (comment.id === id) {
        return { comment, reply: undefined };
      }
      const reply = comment.replies?.find(reply => reply.id === id);
      if (reply) {
        return { comment, reply };
      }
    }
    throw new PluginError('not_found', `Unknown comment ${id}`);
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
      doc.transact(change, 'affine-plugin-comment');
    } finally {
      release();
    }
  }

  /** Marks follow the server if this account may edit the note. */
  async function follow(
    ws: WorkspaceInfo,
    docId: string,
    id: string,
    value: boolean | null
  ) {
    try {
      const doc = await content(ws, docId);
      if (anchorsOf(doc).has(id) && (await mayEdit(ws, docId))) {
        edit(docId, doc, () => mark(doc, id, value));
      }
    } catch (error) {
      // The comment is changed. Editors that show the note mark it themselves.
      lifetime.report('comments.marks', error);
    }
  }

  function selection(doc: Y.Doc, { blockId, start, length }: NewComment) {
    const block = blockId ? blocksOf(doc).get(blockId) : undefined;
    if (!block) {
      throw new PluginError('not_found', `Unknown block ${blockId}`);
    }
    const text = block.get('prop:text');
    if (!(text instanceof Y.Text) || text.length === 0) {
      if (start !== undefined || length !== undefined) {
        throw new PluginError('invalid', 'This block has no text to mark');
      }
      return { block };
    }
    const from = start ?? 0;
    const size = length ?? text.length - from;
    if (
      !Number.isInteger(from) ||
      !Number.isInteger(size) ||
      from < 0 ||
      size < 1 ||
      from + size > text.length
    ) {
      throw new PluginError('invalid', 'The range is not in the text');
    }
    return {
      block,
      text,
      from,
      size,
      quote: text.toString().slice(from, from + size),
    };
  }

  return {
    async list(ws: WorkspaceInfo, docId: string, { signal }: CallOptions = {}) {
      return read(ws, docId, signal);
    },
    watch(
      ws: WorkspaceInfo,
      docId: string,
      callback: (comments: Comment[]) => void,
      onError?: (error: PluginError) => void
    ) {
      const opened = open(ws, docId, 'comments.read');
      const notify = lifetime.timed('event:comments', callback);
      let active = true;
      let running = false;
      // What to do next: ask the server, or only look for the marks again.
      let stale = false;
      let moved = false;
      let comments: DocComment[] | undefined;
      let last: string | undefined;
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
      const emit = async (list: DocComment[]) => {
        const anchors = anchorsOf(await content(ws, docId));
        // The right to read can end while the server answers.
        open(ws, docId, 'comments.read');
        const values = list.map(comment => commentValue(comment, anchors));
        const key = JSON.stringify(values);
        if (active && key !== last) {
          last = key;
          notify(values);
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
            stale = moved = false;
            try {
              if (asking) {
                open(ws, docId, 'comments.read');
                comments = await fetch(opened, docId);
              }
              if (comments) {
                await emit(comments);
              }
            } catch (error) {
              failed(error);
            }
          }
        })()
          .catch(failed)
          .finally(() => {
            running = false;
          });
      };
      const refresh = () => {
        stale = true;
        run();
      };
      const stops = [
        opened.core.comments.subscribe(docId, refresh, failed),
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
        binding.accessChanged.subscribe(refresh),
        binding.closed.subscribe(() => subscription.dispose()),
      ];
      binding.watchStorage(opened.workspace);
      const subscription = lifetime.add(() => {
        active = false;
        stops.forEach(stop => stop());
      }, 'event:comments');
      refresh();
      return subscription;
    },
    async create(
      ws: WorkspaceInfo,
      docId: string,
      input: NewComment,
      { signal }: CallOptions = {}
    ): Promise<Comment> {
      const { core } = open(ws, docId, 'comments.write');
      const request = { ...input };
      checkText(request.text);
      const anchored = request.blockId !== undefined;
      if (
        !anchored &&
        (request.start !== undefined || request.length !== undefined)
      ) {
        throw new PluginError('invalid', 'A range needs a blockId');
      }
      const doc = await content(ws, docId, signal);
      let quote: string | undefined;
      if (anchored) {
        quote = selection(doc, request).quote;
        const allowed = await abortable(
          callSignal(binding, lifetime, signal),
          mayEdit(ws, docId)
        );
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
      // Once sent, the mark follows even if the caller stops waiting.
      const { workspace } = open(ws, docId, 'comments.write');
      const made = await ask(async () => {
        const body = await core.comments.content(request.text, quote);
        lifetime.assertActive();
        signal?.throwIfAborted();
        const created = await core.comments.create(docId, body);
        if (anchored && binding.hasDocument(docId)) {
          try {
            // The text may have changed while the server answered.
            const { block, text, from, size } = selection(doc, request);
            edit(docId, doc, () => {
              if (text) {
                text.format(from, size, { [prefix + created.id]: true });
                return;
              }
              const comments = block.get('prop:comments');
              if (comments instanceof Y.Map) {
                comments.set(created.id, true);
              } else {
                block.set('prop:comments', new Y.Map([[created.id, true]]));
              }
            });
          } catch (error) {
            // The comment exists. It just marks nothing.
            lifetime.report('comments.marks', error);
          }
        }
        return commentValue(created, anchorsOf(doc));
      }, signal);
      writtenBy(core).emit(docId);
      if (made.anchors.length) {
        await whenSaved(context, workspace, [docId]);
      }
      return made;
    },
    async reply(
      ws: WorkspaceInfo,
      docId: string,
      commentId: string,
      text: string,
      { signal }: CallOptions = {}
    ): Promise<CommentReply> {
      const opened = open(ws, docId, 'comments.write');
      checkText(text);
      const { reply } = await find(opened, docId, commentId, signal);
      if (reply) {
        throw new PluginError(
          'invalid',
          'Reply to the comment, not to a reply'
        );
      }
      const made = await ask(async () => {
        const body = await opened.core.comments.content(text);
        lifetime.assertActive();
        signal?.throwIfAborted();
        return opened.core.comments.reply(docId, commentId, body);
      }, signal);
      writtenBy(opened.core).emit(docId);
      return replyValue(made);
    },
    async resolve(
      ws: WorkspaceInfo,
      docId: string,
      commentId: string,
      resolved = true,
      { signal }: CallOptions = {}
    ) {
      const opened = open(ws, docId, 'comments.write');
      const { reply } = await find(opened, docId, commentId, signal);
      if (reply) {
        throw new PluginError('invalid', 'Only a comment can be resolved');
      }
      await ask(
        () => opened.core.comments.resolve(docId, commentId, resolved),
        signal
      );
      writtenBy(opened.core).emit(docId);
      await follow(ws, docId, commentId, !resolved);
    },
    /** Change the words of a comment or a reply. */
    async update(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      text: string,
      { signal }: CallOptions = {}
    ) {
      const opened = open(ws, docId, 'comments.write');
      checkText(text);
      const { comment, reply } = await find(opened, docId, id, signal);
      await ask(async () => {
        const body = await opened.core.comments.content(
          text,
          reply ? undefined : comment.content?.preview
        );
        lifetime.assertActive();
        signal?.throwIfAborted();
        await (reply
          ? opened.core.comments.updateReply(docId, id, body)
          : opened.core.comments.update(docId, id, body));
      }, signal);
      writtenBy(opened.core).emit(docId);
    },
    /** Remove a reply, or a comment with its replies. */
    async remove(
      ws: WorkspaceInfo,
      docId: string,
      id: string,
      { signal }: CallOptions = {}
    ) {
      const opened = open(ws, docId, 'comments.write');
      const { reply } = await find(opened, docId, id, signal);
      await ask(
        async () =>
          reply
            ? opened.core.comments.removeReply(docId, id)
            : opened.core.comments.remove(docId, id),
        signal
      );
      writtenBy(opened.core).emit(docId);
      if (!reply) {
        await follow(ws, docId, id, null);
      }
    },
  };
}
