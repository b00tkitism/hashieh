import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';

import {
  CommentChangeAction,
  createCommentMutation,
  createReplyMutation,
  deleteCommentMutation,
  deleteReplyMutation,
  DocMode,
  listCommentChangesQuery,
  listCommentsQuery,
  resolveCommentMutation,
  updateCommentMutation,
  updateReplyMutation,
  uploadCommentAttachmentMutation,
} from '@affine/graphql';
import {
  applyUpdate,
  Array as YArray,
  Doc as YDoc,
  encodeStateAsUpdate,
  Map as YMap,
} from 'yjs';

import { BackendRuntimeProvider } from '../../../core/backend-runtime';
import { CommentService } from '../../../core/comment/service';
import { DocReader } from '../../../core/doc/reader';
import { RealtimePublisher } from '../../../core/realtime';
import {
  type CommentNotification,
  DocRole,
  NotificationType,
} from '../../../models';
import { Mockers } from '../../mocks';
import { createRealtimeClient, realtimeRequest } from '../realtime';
import { app, e2e } from '../test';

async function init() {
  const other = await app.create(Mockers.User);
  const member = await app.create(Mockers.User);
  const owner = await app.create(Mockers.User);

  const workspace = await app.create(Mockers.Workspace, {
    owner,
  });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: member.id,
  });

  const teamWorkspace = await app.create(Mockers.Workspace, {
    owner,
  });
  await app.create(Mockers.TeamWorkspace, {
    id: teamWorkspace.id,
  });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: teamWorkspace.id,
    userId: member.id,
  });

  return {
    other,
    member,
    owner,
    workspace,
    teamWorkspace,
  };
}

const { owner, workspace, member, other, teamWorkspace } = await init();

async function notificationCount(...userIds: string[]) {
  return (
    await Promise.all(
      userIds.map(userId =>
        app.models.notification.countByUserId(userId, { includeRead: true })
      )
    )
  ).reduce((total, count) => total + count, 0);
}

async function latestNotification(userId: string) {
  const notifications = await app.models.notification.findManyByUserId(userId, {
    includeRead: true,
    first: 1,
    offset: 0,
  });
  return notifications[0] as CommentNotification;
}

// #region comment

e2e(
  'comment entries use scoped cursors and protect concurrent edits',
  async t => {
    const { teamWorkspace, owner, member, other } = await init();
    const workspaceId = teamWorkspace.id,
      docId = randomUUID();
    await app.create(Mockers.DocUser, {
      workspaceId,
      docId,
      userId: member.id,
      type: DocRole.Reader,
    });
    const sockets = await Promise.all(
      [owner, member, other].map(user => createRealtimeClient(app, user))
    );
    t.teardown(() => sockets.forEach(s => s.disconnect()));
    const service = app.get(CommentService);
    const target = { workspaceId, docId };
    const common = { docTitle: 'test', docMode: DocMode.page };
    const snapshot = (text: string) => ({
      type: 'page',
      meta: { id: 'doc', tags: [], title: '', createDate: 1000 },
      blocks: {
        type: 'block',
        version: 2,
        id: 'page',
        flavour: 'affine:page',
        props: {},
        children: [
          {
            type: 'block',
            version: 1,
            id: 'note',
            flavour: 'affine:note',
            props: {},
            children: [
              {
                type: 'block',
                version: 1,
                id: 'body',
                flavour: 'affine:paragraph',
                props: {
                  type: 'text',
                  collapsed: false,
                  text: {
                    '$blocksuite:internal:text$': true,
                    delta: [{ insert: text }],
                  },
                },
                children: [],
              },
            ],
          },
        ],
      },
    });
    const content = {
      snapshot: snapshot('first'),
      preview: 'keep quote',
      // Opaque attachment metadata must not consume the text budget.
      attachments: [{ id: 'keep', metadata: 'x'.repeat(140000) }],
      mode: 'edgeless',
    };
    const create = (docId: string) =>
      service.createComment(owner.id, { ...target, docId, ...common, content });
    const first = await create(docId);
    const second = await create(docId);
    const elsewhere = await create(randomUUID());
    const reply = await service.createReply(owner.id, {
      commentId: first.id,
      ...common,
      content: { ...content, mode: 'page' },
    });
    const page = (
      index: number,
      filter: {
        id?: string;
        after?: string;
        threadId?: string;
        limit?: number;
      } = {}
    ) =>
      realtimeRequest(sockets[index], 'comment.entries.get', {
        ...target,
        limit: 1,
        ...filter,
      });
    const edit = (
      index: number,
      kind: 'comment' | 'reply',
      id: string,
      expectedUpdatedAt: number,
      text: string,
      accountId = owner.id
    ) =>
      realtimeRequest(sockets[index], 'comment.snapshot.replace', {
        ...target,
        accountId,
        id,
        kind,
        expectedUpdatedAt,
        snapshot: snapshot(text),
      });
    const a = await page(0);
    t.is(a.accountId, owner.id);
    t.is(a.workspaceId, workspaceId);
    t.is(a.docId, docId);
    t.is(a.items.length, 1);
    t.is(a.items[0].id, first.id);
    t.is(a.items[0].threadId, first.id);
    t.is(a.items[0].kind, 'comment');
    t.deepEqual(a.items[0].content, {
      snapshot: snapshot('first'),
      preview: 'keep quote',
    });
    t.is(a.hasMore, true);
    t.deepEqual(Object.keys(a.items[0].user).sort(), [
      'avatarUrl',
      'id',
      'name',
    ]);
    const b = await page(0, { after: first.id });
    t.false(b.hasMore);
    t.is(b.items[0].id, second.id);
    const replies = await page(0, { threadId: first.id });
    t.deepEqual(
      replies.items.map(item => item.id),
      [reply.id]
    );
    t.is(a.items[0].mode, 'edgeless');
    t.is(replies.items[0].mode, 'edgeless');
    t.is(replies.items[0].kind, 'reply');
    t.is(replies.items[0].threadId, first.id);
    t.deepEqual((await page(0, { id: reply.id })).items, replies.items);
    t.deepEqual((await page(0, { id: elsewhere.id })).items, []);
    t.true((await page(0, { after: elsewhere.id })).stale);
    t.true((await page(0, { threadId: second.id, after: reply.id })).stale);
    t.true((await page(0, { after: 'gone' })).stale);
    await t.throwsAsync(page(2));
    for (const limit of [0, 51, 2.1]) await t.throwsAsync(page(0, { limit }));
    const version = a.items[0].updatedAt;
    const duplicate = snapshot('duplicate block');
    duplicate.blocks.children[0].id = 'page';
    const link = snapshot('unsupported link');
    Object.assign(link.blocks.children[0].children[0].props.text.delta[0], {
      attributes: { link: 'javascript:void(0)' },
    });
    for (const malformed of [
      { blocks: {} },
      snapshot(''),
      snapshot('x'.repeat(10001)),
      duplicate,
      link,
    ]) {
      await t.throwsAsync(
        realtimeRequest(sockets[0], 'comment.snapshot.replace', {
          ...target,
          accountId: owner.id,
          id: first.id,
          kind: 'comment',
          expectedUpdatedAt: version,
          snapshot: malformed,
        })
      );
    }
    t.deepEqual((await page(0, { id: first.id })).items, a.items);
    await t.throwsAsync(
      edit(0, 'comment', first.id, version, 'other login', member.id)
    );
    await t.throwsAsync(
      edit(1, 'comment', first.id, version, 'reader', member.id)
    );
    await t.throwsAsync(
      edit(2, 'comment', first.id, version, 'outsider', other.id)
    );
    for (const entry of [a.items[0], replies.items[0]]) {
      const changes = await Promise.all(
        ['one', 'two'].map(text =>
          edit(0, entry.kind, entry.id, entry.updatedAt, text)
        )
      );
      t.deepEqual(changes.map(r => r.status).sort(), ['stale', 'updated']);
      const winner = changes.findIndex(r => r.status === 'updated');
      const saved = (await page(0, { id: entry.id })).items[0];
      t.true(saved.updatedAt > entry.updatedAt);
      const actual =
        entry.kind === 'reply'
          ? await service.getReply(entry.id)
          : await service.getComment(entry.id);
      t.deepEqual(actual?.content, {
        ...content,
        ...(entry.kind === 'reply' && { mode: 'page' }),
        snapshot: snapshot(winner === 0 ? 'one' : 'two'),
      });
      t.deepEqual(saved.content, {
        snapshot: snapshot(winner === 0 ? 'one' : 'two'),
        preview: 'keep quote',
      });
      t.is(
        (await edit(0, entry.kind, entry.id, entry.updatedAt, 'old')).status,
        'stale'
      );
      t.deepEqual((await page(0, { id: entry.id })).items, [saved]);
    }
    t.is(
      (
        await edit(
          0,
          'comment',
          elsewhere.id,
          elsewhere.updatedAt.getTime(),
          'wrong note'
        )
      ).status,
      'stale'
    );
    await service.deleteComment(owner.id, first.id);
    t.deepEqual((await page(0, { id: reply.id })).items, []);
    t.deepEqual((await page(0, { threadId: first.id })).items, []);
    t.is((await page(0, { after: first.id })).items[0].id, second.id);
    t.is(
      (await edit(0, 'reply', reply.id, replies.items[0].updatedAt, 'orphan'))
        .status,
      'stale'
    );
  }
);

e2e('should create comment work', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const result = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });
  t.truthy(result.createComment.id);
  t.false(result.createComment.resolved);
  t.is(result.createComment.replies.length, 0);

  await app.login(member);
  const result2 = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });
  t.truthy(result2.createComment.id);
  t.false(result2.createComment.resolved);
  t.is(result2.createComment.replies.length, 0);

  const logicalId = randomUUID();
  for (const [id, defaultRole] of [
    [docId, DocRole.None],
    [logicalId, DocRole.Manager],
  ] as const) {
    await app.create(Mockers.DocSnapshot, {
      workspaceId: workspace.id,
      user: owner,
      docId: id,
      blob: Buffer.from([0, 0]),
    });
    await app.create(Mockers.DocMeta, {
      workspaceId: workspace.id,
      docId: id,
      defaultRole,
    });
  }
  const root = new YDoc();
  const rootSnapshot = await app
    .get(DocReader)
    .getDoc(workspace.id, workspace.id);
  if (rootSnapshot) applyUpdate(root, rootSnapshot.bin);
  const existingPages = root.getMap('meta').get('pages');
  const pages =
    existingPages instanceof YArray
      ? existingPages
      : new YArray<YMap<unknown>>();
  if (!(existingPages instanceof YArray))
    root.getMap('meta').set('pages', pages);
  pages.push([new YMap([['id', logicalId]])]);
  root.getMap('spaces').set(logicalId, new YDoc({ guid: docId }));
  await app.models.doc.createUpdates([
    {
      spaceId: workspace.id,
      docId: workspace.id,
      blob: Buffer.from(encodeStateAsUpdate(root)),
      timestamp: Date.now(),
      editorId: owner.id,
    },
  ]);
  root.destroy();
  const activation = mock.method(
    app.get(BackendRuntimeProvider),
    'getWorkspaceLifecycleActiveV1',
    async () => false
  );
  const publisher = mock.method(app.get(RealtimePublisher), 'publish');
  t.teardown(() => {
    activation.mock.restore();
    publisher.mock.restore();
  });
  const list = {
    query: listCommentsQuery,
    variables: {
      workspaceId: workspace.id,
      docId: logicalId,
      pagination: { after: '' },
    },
  };
  const create = {
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId: logicalId,
        docMode: DocMode.page,
        docTitle: 'legacy',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'through logical ID' }],
        },
      },
    },
  };
  const upload = () =>
    app
      .POST('/graphql')
      .field(
        'operations',
        JSON.stringify({
          query: uploadCommentAttachmentMutation.query,
          operationName: uploadCommentAttachmentMutation.op,
          variables: {
            workspaceId: workspace.id,
            docId: logicalId,
            attachment: null,
          },
        })
      )
      .field('map', JSON.stringify({ '0': ['variables.attachment'] }))
      .attach('0', Buffer.from('legacy attachment'), 'legacy.txt');
  await t.throwsAsync(app.gql(list));
  await t.throwsAsync(app.gql(create));
  t.truthy((await upload()).body.errors);
  await app.models.docAccessPolicy.upsert(workspace.id, docId, {
    defaultRole: DocRole.Commenter,
  });
  await app.models.docAccessPolicy.upsert(workspace.id, logicalId, {
    defaultRole: DocRole.None,
  });
  const listed = await app.gql(list);
  t.deepEqual(
    listed.workspace.comments.edges.map(edge => edge.node.id).sort(),
    [result.createComment.id, result2.createComment.id].sort()
  );
  const created = await app.gql(create);
  t.is(
    (await app.get(CommentService).getComment(created.createComment.id))?.docId,
    docId
  );
  for (const notifiedId of [logicalId, docId]) {
    t.true(
      publisher.mock.calls.some(
        ({ arguments: args }) =>
          args[0] === 'comment.changed' &&
          'docId' in args[1] &&
          args[1].docId === notifiedId
      )
    );
  }
  const changes = await app.gql({
    query: listCommentChangesQuery,
    variables: {
      workspaceId: workspace.id,
      docId: logicalId,
      pagination: { after: '', first: 10 },
    },
  });
  t.true(
    changes.workspace.commentChanges.edges.some(
      edge => edge.node.id === created.createComment.id
    )
  );
  const uploaded = await upload();
  t.falsy(uploaded.body.errors);
  const url = new URL(uploaded.body.data.uploadCommentAttachment);
  t.true(url.pathname.includes(`/docs/${docId}/`));
  for (const requestedId of [logicalId, docId]) {
    const response = await app
      .GET(url.pathname.replace(`/docs/${docId}/`, `/docs/${requestedId}/`))
      .expect(200);
    t.is(response.text, 'legacy attachment');
  }
  await app.models.docAccessPolicy.upsert(workspace.id, docId, {
    defaultRole: DocRole.None,
  });
  await app.models.docAccessPolicy.upsert(workspace.id, logicalId, {
    defaultRole: DocRole.Manager,
  });
  await app
    .GET(url.pathname.replace(`/docs/${docId}/`, `/docs/${logicalId}/`))
    .expect(403);
});

e2e('should create comment with mentions work', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Owner,
  });

  await app.login(member);

  const count = await notificationCount(owner.id);
  const result = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
        mentions: [
          // send
          owner.id,
          // ignore doc owner himself
          member.id,
          // ignore not workspace member
          other.id,
        ],
      },
    },
  });

  t.truthy(result.createComment.id);
  t.false(result.createComment.resolved);
  t.is(result.createComment.replies.length, 0);
  // only send one notification to owner
  t.is(await notificationCount(owner.id), count + 1);
  const notification = await latestNotification(owner.id);
  t.is(notification.userId, owner.id);
  t.is(notification.type, NotificationType.CommentMention);
});

e2e('should create comment work when user is Commenter', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Commenter,
  });

  await app.login(member);
  const result = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });
  t.truthy(result.createComment.id);
  t.false(result.createComment.resolved);
  t.is(result.createComment.replies.length, 0);
});

e2e('should create comment failed when user is not member', async t => {
  const docId = randomUUID();

  await app.login(other);

  await t.throwsAsync(
    app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: workspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Create action on doc/,
    }
  );
});

e2e('should create comment failed when user is Reader', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Reader,
  });

  await app.login(member);

  await t.throwsAsync(
    app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: teamWorkspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Create action on doc/,
    }
  );
});

e2e('should update comment work', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: updateCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test update' }],
        },
      },
    },
  });

  t.truthy(result.updateComment);
});

e2e('should update comment work by doc Editor', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Editor,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);
  const result = await app.gql({
    query: updateCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test update' }],
        },
      },
    },
  });

  t.truthy(result.updateComment);
});

e2e('should update comment failed without update permission', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Reader,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);

  await t.throwsAsync(
    app.gql({
      query: updateCommentMutation,
      variables: {
        input: {
          id: createResult.createComment.id,
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test update' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Moderate action on doc/,
    }
  );
});

e2e('should update comment failed when comment not found', async t => {
  await app.login(owner);
  await t.throwsAsync(
    app.gql({
      query: updateCommentMutation,
      variables: {
        input: {
          id: 'not-found',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message: /Comment not found/,
    }
  );
});

e2e('should resolve comment work', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: resolveCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        resolved: true,
      },
    },
  });

  t.truthy(result.resolveComment);

  // unresolved
  const result2 = await app.gql({
    query: resolveCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        resolved: false,
      },
    },
  });

  t.truthy(result2.resolveComment);

  // resolve by doc editor
  await app.login(member);
  const result3 = await app.gql({
    query: resolveCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        resolved: true,
      },
    },
  });

  t.truthy(result3.resolveComment);
});

e2e('should resolve comment work by doc Commenter himself', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Commenter,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: resolveCommentMutation,
    variables: {
      input: {
        id: createResult.createComment.id,
        resolved: true,
      },
    },
  });

  t.truthy(result.resolveComment);
});

e2e('should resolve comment failed by doc Reader user', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Reader,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);
  await t.throwsAsync(
    app.gql({
      query: resolveCommentMutation,
      variables: {
        input: {
          id: createResult.createComment.id,
          resolved: true,
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Moderate action on doc/,
    }
  );
});

e2e('should resolve comment failed when comment not found', async t => {
  await app.login(owner);
  await t.throwsAsync(
    app.gql({
      query: resolveCommentMutation,
      variables: {
        input: {
          id: 'not-found',
          resolved: true,
        },
      },
    }),
    {
      message: /Comment not found/,
    }
  );
});

e2e('should delete comment work', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: deleteCommentMutation,
    variables: {
      id: createResult.createComment.id,
    },
  });

  t.truthy(result.deleteComment);
});

// #endregion

// #region reply

e2e('should create reply work', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  t.truthy(result.createReply.id);
  t.is(result.createReply.commentId, createResult.createComment.id);
});

e2e('should create reply with mentions work', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Owner,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const count = await notificationCount(owner.id);
  const result = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
        mentions: [
          // send
          owner.id,
          // ignore doc owner himself
          member.id,
          // ignore not workspace member
          other.id,
        ],
      },
    },
  });

  t.truthy(result.createReply.id);
  t.is(result.createReply.commentId, createResult.createComment.id);
  // only send one notification to owner
  t.is(await notificationCount(owner.id), count + 1);
  const notification = await latestNotification(owner.id);
  t.is(notification.userId, owner.id);
  t.is(notification.body.replyId, result.createReply.id);
  t.is(notification.type, NotificationType.CommentMention);
});

e2e(
  'should create reply and send comment notification to doc owner',
  async t => {
    const docId = randomUUID();
    await app.create(Mockers.DocUser, {
      workspaceId: teamWorkspace.id,
      docId,
      userId: member.id,
      type: DocRole.Owner,
    });

    await app.login(owner);
    const createResult = await app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: teamWorkspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    const count = await notificationCount(member.id);
    const result = await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    t.truthy(result.createReply.id);
    t.is(result.createReply.commentId, createResult.createComment.id);
    t.is(await notificationCount(member.id), count + 1);
    const notification = await latestNotification(member.id);
    t.is(notification.userId, member.id);
    t.is(notification.body.replyId, result.createReply.id);
    t.is(notification.type, NotificationType.Comment);
  }
);

e2e(
  'should create reply and send comment notification to comment author',
  async t => {
    const docId = randomUUID();
    await app.create(Mockers.DocUser, {
      workspaceId: teamWorkspace.id,
      docId,
      userId: owner.id,
      type: DocRole.Owner,
    });

    await app.login(member);
    const createResult = await app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: teamWorkspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    // owner login to create reply and send notification to comment author: member
    await app.login(owner);
    const count = await notificationCount(member.id);
    const result = await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    t.truthy(result.createReply.id);
    t.is(result.createReply.commentId, createResult.createComment.id);
    t.is(await notificationCount(member.id), count + 1);
    const notification = await latestNotification(member.id);
    t.is(notification.userId, member.id);
    t.is(notification.body.replyId, result.createReply.id);
    t.is(notification.type, NotificationType.Comment);
  }
);

e2e(
  'should create reply and send comment notification to comment author only when author is doc owner',
  async t => {
    const docId = randomUUID();
    await app.create(Mockers.DocUser, {
      workspaceId: teamWorkspace.id,
      docId,
      userId: member.id,
      type: DocRole.Owner,
    });

    await app.login(member);
    const createResult = await app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: teamWorkspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    await app.login(owner);
    const count = await notificationCount(member.id);
    const result = await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    t.truthy(result.createReply.id);
    t.is(result.createReply.commentId, createResult.createComment.id);
    t.is(await notificationCount(member.id), count + 1);
    const notification = await latestNotification(member.id);
    t.is(notification.userId, member.id);
    t.is(notification.body.replyId, result.createReply.id);
    t.is(notification.type, NotificationType.Comment);
  }
);

e2e('should send comment mention notification is high priority', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Owner,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(owner);
  const count = await notificationCount(member.id);
  const result = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
        mentions: [member.id],
      },
    },
  });

  t.truthy(result.createReply.id);
  t.is(result.createReply.commentId, createResult.createComment.id);
  t.is(await notificationCount(member.id), count + 1);
  const notification = await latestNotification(member.id);
  t.is(notification.userId, member.id);
  t.is(notification.body.replyId, result.createReply.id);
  t.is(notification.type, NotificationType.CommentMention);
});

e2e(
  'should notify current repliers but exclude recipients whose access was revoked',
  async t => {
    const docId = randomUUID();
    await app.create(Mockers.DocUser, {
      workspaceId: teamWorkspace.id,
      docId,
      userId: member.id,
      type: DocRole.Owner,
    });
    await app.create(Mockers.DocUser, {
      workspaceId: teamWorkspace.id,
      docId,
      userId: other.id,
      type: DocRole.Commenter,
    });

    await app.login(member);
    const createResult = await app.gql({
      query: createCommentMutation,
      variables: {
        input: {
          workspaceId: teamWorkspace.id,
          docId,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    await app.login(owner);
    await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    // notify to all repliers: member and owner
    const count = await notificationCount(member.id, owner.id);
    await app.login(other);
    const result = await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    });

    t.truthy(result.createReply.id);
    t.is(result.createReply.commentId, createResult.createComment.id);
    t.is(await notificationCount(member.id, owner.id), count + 2);
    const notification = await latestNotification(owner.id);
    t.is(notification.userId, owner.id);
    t.is(notification.body.replyId, result.createReply.id);
    t.is(notification.type, NotificationType.Comment);
    await app.models.docUser.delete(teamWorkspace.id, docId, other.id);
    const revokedCount = await notificationCount(other.id);
    const memberCount = await notificationCount(member.id);
    await app.login(owner);
    await app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'private update',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'private update' }],
          },
        },
      },
    });
    t.is(await notificationCount(other.id), revokedCount);
    t.is(await notificationCount(member.id), memberCount + 1);
  }
);

e2e('should create reply work when user is Commenter', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Commenter,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  t.truthy(result.createReply.id);
  t.is(result.createReply.commentId, createResult.createComment.id);
});

e2e('should create reply failed when comment not found', async t => {
  await app.login(owner);
  await t.throwsAsync(
    app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: 'not-found',
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message: /Comment not found/,
    }
  );
});

e2e('should create reply failed when user is not member', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(other);
  await t.throwsAsync(
    app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Create action on doc/,
    }
  );
});

e2e('should create reply failed when user is Reader', async t => {
  const docId = randomUUID();

  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Reader,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);
  await t.throwsAsync(
    app.gql({
      query: createReplyMutation,
      variables: {
        input: {
          commentId: createResult.createComment.id,
          docMode: DocMode.page,
          docTitle: 'test',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Create action on doc/,
    }
  );
});

e2e('should update reply work when user is reply owner', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: updateReplyMutation,
    variables: {
      input: {
        id: createReplyResult.createReply.id,
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test update' }],
        },
      },
    },
  });

  t.truthy(result.updateReply);
});

e2e('should update reply work by doc Editor', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Editor,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);
  const result = await app.gql({
    query: updateReplyMutation,
    variables: {
      input: {
        id: createReplyResult.createReply.id,
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test update' }],
        },
      },
    },
  });

  t.truthy(result.updateReply);
});

e2e('should update reply failed without update permission', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Reader,
  });

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  await app.login(member);
  await t.throwsAsync(
    app.gql({
      query: updateReplyMutation,
      variables: {
        input: {
          id: createReplyResult.createReply.id,
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test update' }],
          },
        },
      },
    }),
    {
      message:
        /You do not have permission to perform Doc\.Comments\.Moderate action on doc/,
    }
  );
});

e2e('should update reply failed when reply not found', async t => {
  await app.login(owner);
  await t.throwsAsync(
    app.gql({
      query: updateReplyMutation,
      variables: {
        input: {
          id: 'not-found',
          content: {
            type: 'paragraph',
            content: [{ type: 'text', text: 'test' }],
          },
        },
      },
    }),
    {
      message: /Reply not found/,
    }
  );
});

e2e('should delete reply work when user is reply owner', async t => {
  const docId = randomUUID();

  await app.login(owner);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: deleteReplyMutation,
    variables: {
      id: createReplyResult.createReply.id,
    },
  });

  t.truthy(result.deleteReply);
});

e2e('should delete reply work when user is doc Editor', async t => {
  const docId = randomUUID();
  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Editor,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: deleteReplyMutation,
    variables: {
      id: createReplyResult.createReply.id,
    },
  });

  t.truthy(result.deleteReply);
});

e2e('should delete reply work when user is doc Manager', async t => {
  const docId = randomUUID();

  await app.create(Mockers.DocUser, {
    workspaceId: teamWorkspace.id,
    docId,
    userId: member.id,
    type: DocRole.Manager,
  });

  await app.login(member);
  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: teamWorkspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const createReplyResult = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: deleteReplyMutation,
    variables: {
      id: createReplyResult.createReply.id,
    },
  });

  t.truthy(result.deleteReply);
});

e2e('should delete reply failed when reply not found', async t => {
  await app.login(owner);
  await t.throwsAsync(
    app.gql({
      query: deleteReplyMutation,
      variables: {
        id: 'not-found',
      },
    }),
    {
      message: /Reply not found/,
    }
  );
});

// #endregion

// #region list comments and changes

e2e('should list comments and changes work', async t => {
  const docId = randomUUID();

  // 3 comments and 2 replies

  await app.login(owner);

  const createResult = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 1' }],
        },
      },
    },
  });

  await app.login(member);

  const createResult2 = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 2' }],
        },
      },
    },
  });

  const createResult3 = await app.gql({
    query: createCommentMutation,
    variables: {
      input: {
        workspaceId: workspace.id,
        docId,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 3' }],
        },
      },
    },
  });

  const createReplyResult1 = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 1 reply 1' }],
        },
      },
    },
  });

  await app.login(owner);

  const createReplyResult2 = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 1 reply 2' }],
        },
      },
    },
  });

  const result = await app.gql({
    query: listCommentsQuery,
    variables: {
      workspaceId: workspace.id,
      docId,
      pagination: {
        after: '',
      },
    },
  });

  // - comment-3 + member
  // - comment-2 + member
  // - comment-1 + owner
  //   - reply-1 + member
  //   - reply-2 + owner
  t.is(result.workspace.comments.totalCount, 3);
  t.is(result.workspace.comments.edges.length, 3);

  const comments = result.workspace.comments.edges.map(edge => edge.node);
  t.is(comments[0].id, createResult3.createComment.id);
  t.is(comments[0].user.id, member.id);
  t.is(comments[0].replies.length, 0);

  t.is(comments[1].id, createResult2.createComment.id);
  t.is(comments[1].user.id, member.id);
  t.is(comments[1].replies.length, 0);

  t.is(comments[2].id, createResult.createComment.id);
  t.is(comments[2].user.id, owner.id);
  t.is(comments[2].replies.length, 2);
  t.is(comments[2].replies[0].id, createReplyResult1.createReply.id);
  t.is(comments[2].replies[0].user.id, member.id);
  t.is(comments[2].replies[1].id, createReplyResult2.createReply.id);
  t.is(comments[2].replies[1].user.id, owner.id);

  // use listComments.pageInfo.startCursor as listCommentChanges.pagination.after
  let cursor = result.workspace.comments.pageInfo.startCursor;

  let result2 = await app.gql({
    query: listCommentChangesQuery,
    variables: {
      workspaceId: workspace.id,
      docId,
      pagination: {
        after: cursor,
      },
    },
  });

  // no changes
  t.is(result2.workspace.commentChanges.edges.length, 0);
  // cursor is not changed
  t.is(result2.workspace.commentChanges.pageInfo.endCursor, cursor);
  cursor = result2.workspace.commentChanges.pageInfo.endCursor;
  t.truthy(cursor);

  // new reply and delete comment1
  const createReplyResult3 = await app.gql({
    query: createReplyMutation,
    variables: {
      input: {
        commentId: createResult.createComment.id,
        docMode: DocMode.page,
        docTitle: 'test',
        content: {
          type: 'paragraph',
          content: [{ type: 'text', text: 'test 1 reply 3' }],
        },
      },
    },
  });

  await app.gql({
    query: deleteCommentMutation,
    variables: {
      id: createResult.createComment.id,
    },
  });

  result2 = await app.gql({
    query: listCommentChangesQuery,
    variables: {
      workspaceId: workspace.id,
      docId,
      pagination: {
        after: cursor,
      },
    },
  });

  t.is(result2.workspace.commentChanges.edges.length, 2);
  t.is(
    result2.workspace.commentChanges.edges[0].node.id,
    createResult.createComment.id
  );
  t.is(
    result2.workspace.commentChanges.edges[0].node.action,
    CommentChangeAction.delete
  );
  t.is(
    result2.workspace.commentChanges.edges[1].node.id,
    createReplyResult3.createReply.id
  );
  t.is(
    result2.workspace.commentChanges.edges[1].node.commentId,
    createReplyResult3.createReply.commentId
  );
  t.is(
    result2.workspace.commentChanges.edges[1].node.action,
    CommentChangeAction.update
  );

  // cursor is changed
  t.not(result2.workspace.commentChanges.pageInfo.endCursor, cursor);
  cursor = result2.workspace.commentChanges.pageInfo.endCursor;

  // again, no changes
  result2 = await app.gql({
    query: listCommentChangesQuery,
    variables: {
      workspaceId: workspace.id,
      docId,
      pagination: {
        after: cursor,
      },
    },
  });

  t.is(result2.workspace.commentChanges.edges.length, 0);
  t.is(result2.workspace.commentChanges.pageInfo.endCursor, cursor);
});

// #endregion

// #region comment attachment

e2e('should upload comment attachment work', async t => {
  const docId = randomUUID();

  await app.login(owner);

  const buffer = Buffer.from('test');

  const res = await app
    .POST('/graphql')
    .field(
      'operations',
      JSON.stringify({
        name: 'uploadCommentAttachment',
        query: `mutation uploadCommentAttachment($attachment: Upload!) {
              uploadCommentAttachment(workspaceId: "${workspace.id}", docId: "${docId}", attachment: $attachment)
            }`,
        variables: { attachment: null },
      })
    )
    .field('map', JSON.stringify({ '0': ['variables.attachment'] }))
    .attach(
      '0',
      buffer,
      `attachment-${Math.random().toString(16).substring(2, 10)}.txt`
    )
    .expect(200);

  t.regex(
    res.body.data.uploadCommentAttachment,
    /^http:\/\/localhost:3010\/api\/workspaces\/[a-f0-9-]+\/docs\/[a-f0-9-]+\/comment-attachments\/[a-f0-9-]+$/
  );
});

e2e(
  'should upload comment attachment failed when user has no permission',
  async t => {
    const docId = randomUUID();
    await app.login(other);

    const buffer = Buffer.from('test');

    const res = await app
      .POST('/graphql')
      .field(
        'operations',
        JSON.stringify({
          name: 'uploadCommentAttachment',
          query: `mutation uploadCommentAttachment($attachment: Upload!) {
              uploadCommentAttachment(workspaceId: "${workspace.id}", docId: "${docId}", attachment: $attachment)
            }`,
          variables: { attachment: null },
        })
      )
      .field('map', JSON.stringify({ '0': ['variables.attachment'] }))
      .attach(
        '0',
        buffer,
        `attachment-${Math.random().toString(16).substring(2, 10)}.txt`
      )
      .expect(200);

    t.regex(
      res.body.errors[0].message,
      /You do not have permission to perform Doc\.Comments\.Create action on doc/
    );
  }
);

e2e(
  'should upload comment attachment failed when attachment size exceeds the limit',
  async t => {
    const docId = randomUUID();
    await app.login(owner);

    const buffer = Buffer.alloc(10 * 1024 * 1024 + 1);

    const res = await app
      .POST('/graphql')
      .field(
        'operations',
        JSON.stringify({
          name: 'uploadCommentAttachment',
          query: `mutation uploadCommentAttachment($attachment: Upload!) {
              uploadCommentAttachment(workspaceId: "${workspace.id}", docId: "${docId}", attachment: $attachment)
            }`,
          variables: { attachment: null },
        })
      )
      .field('map', JSON.stringify({ '0': ['variables.attachment'] }))
      .attach(
        '0',
        buffer,
        `attachment-${Math.random().toString(16).substring(2, 10)}.txt`
      )
      .expect(200);

    t.regex(
      res.body.errors[0].message,
      /You have exceeded the comment attachment size quota/
    );
  }
);

// #endregion
