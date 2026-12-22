import { randomUUID } from 'node:crypto';

import { PrismaClient, type User, type Workspace } from '@prisma/client';
import ava, { type TestFn } from 'ava';

import { Cache, CopilotMessageNotFound } from '../../base';
import { CopilotSessionModel, UserModel, WorkspaceModel } from '../../models';
import { CompatSubmissionStore } from '../../plugins/copilot/compat/submission-store';
import { ConversationInboxService } from '../../plugins/copilot/conversation/inbox';
import { ChatSessionService } from '../../plugins/copilot/session';
import { createTestingModule, type TestingModule } from '../utils';

const test = ava as TestFn<{
  module: TestingModule;
  db: PrismaClient;
  inbox: ConversationInboxService;
  sessions: ChatSessionService;
  submissions: CompatSubmissionStore;
}>;

let user: User;
let workspace: Workspace;

test.before(async t => {
  const module = await createTestingModule();
  t.context = {
    module,
    db: module.get(PrismaClient),
    inbox: module.get(ConversationInboxService),
    sessions: module.get(ChatSessionService),
    submissions: module.get(CompatSubmissionStore),
  };
});

test.beforeEach(async t => {
  await t.context.module.initTestingDB();
  user = await t.context.module
    .get(UserModel)
    .create({ email: 'test@affine.pro' });
  workspace = await t.context.module.get(WorkspaceModel).create(user.id);
});

test.after.always(async t => {
  await t.context.module.close();
});

type Services = Pick<
  (typeof test extends TestFn<infer Context> ? Context : never) & object,
  'module' | 'db' | 'inbox' | 'sessions' | 'submissions'
>;

async function createSession({ module }: Services, userId = user.id) {
  const sessionId = randomUUID();
  await module.get(CopilotSessionModel).create({
    sessionId,
    userId,
    workspaceId: workspace.id,
    docId: null,
    pinned: false,
    title: null,
    promptName: 'Chat With AFFiNE AI',
    promptAction: null,
  });
  return { sessionId, workspaceId: workspace.id };
}

function submit({ submissions }: Services, sessionId: string) {
  return submissions.create({
    userId: user.id,
    workspaceId: workspace.id,
    sessionId,
    content: 'hello',
  });
}

function accept(
  { sessions, submissions }: Services,
  sessionId: string,
  messageId: string
) {
  return sessions.acceptSubmission(
    {
      sessionId,
      userId: user.id,
      workspaceId: workspace.id,
      compatSubmissionId: messageId,
      turn: {
        conversationId: sessionId,
        role: 'user',
        content: 'hello',
        attachments: [],
        metadata: {},
        renderTrace: [],
        toolEvents: [],
        createdAt: new Date(),
      },
    },
    async () => !!(await submissions.get(messageId, user.id))
  );
}

function count({ db }: Services, sessionId: string) {
  return db.aiSessionMessage.count({ where: { sessionId } });
}

test('a withdrawn message can never reach the chat, and withdrawing repeats safely', async t => {
  const session = await createSession(t.context);
  const id = await submit(t.context, session.sessionId);
  t.true(await t.context.inbox.withdrawMessage(user.id, id, session));
  t.true(await t.context.inbox.withdrawMessage(user.id, id, session));
  t.is(await t.context.submissions.get(id, user.id), undefined);
  await t.throwsAsync(accept(t.context, session.sessionId, id), {
    instanceOf: CopilotMessageNotFound,
  });
  t.is(await count(t.context, session.sessionId), 0);
});

test('an accepted message is reported, even after its cached receipt is gone', async t => {
  const session = await createSession(t.context);
  const id = await submit(t.context, session.sessionId);
  const turn = await accept(t.context, session.sessionId, id);
  t.false(await t.context.inbox.withdrawMessage(user.id, id, session));
  await t.context.submissions.markAccepted(id, user.id, {
    sessionId: session.sessionId,
    turnId: turn.id ?? '',
  });
  t.false(await t.context.inbox.withdrawMessage(user.id, id, session));
  t.is((await accept(t.context, session.sessionId, id)).id, turn.id);
  t.is(await count(t.context, session.sessionId), 1);
});

test('accepting and withdrawing at the same time has exactly one outcome', async t => {
  const session = await createSession(t.context);
  const outcomes = { accepted: 0, withdrawn: 0 };
  for (let round = 0; round < 60; round++) {
    const id = await submit(t.context, session.sessionId);
    const before = await count(t.context, session.sessionId);
    const accepting = () =>
      accept(t.context, session.sessionId, id).then(
        turn => turn.id,
        error => {
          t.true(error instanceof CopilotMessageNotFound);
          return undefined;
        }
      );
    const withdrawing = () =>
      t.context.inbox.withdrawMessage(user.id, id, session);
    const race =
      round % 2
        ? [accepting(), withdrawing(), accepting(), withdrawing()]
        : [withdrawing(), accepting(), withdrawing(), accepting()];
    const results = await Promise.all(race);
    const turns = results.filter(value => typeof value === 'string');
    const withdrawn = results.filter(value => value === true).length;
    const added = (await count(t.context, session.sessionId)) - before;
    if (added) {
      outcomes.accepted++;
      t.is(added, 1);
      t.is(new Set(turns).size, 1);
      t.is(withdrawn, 0);
    } else {
      outcomes.withdrawn++;
      t.is(turns.length, 0);
      t.is(withdrawn, 2);
    }
  }
  t.log(outcomes);
  t.true(outcomes.accepted > 0 && outcomes.withdrawn > 0);
});

test('a message cannot be withdrawn through another chat or by another user', async t => {
  const session = await createSession(t.context);
  const other = await createSession(t.context);
  const id = await submit(t.context, session.sessionId);
  await t.throwsAsync(t.context.inbox.withdrawMessage(user.id, id, other), {
    instanceOf: CopilotMessageNotFound,
  });
  const stranger = await t.context.module
    .get(UserModel)
    .create({ email: 'other@affine.pro' });
  await t.context.inbox.withdrawMessage(stranger.id, id, session);
  t.truthy(await t.context.submissions.get(id, user.id));
  await accept(t.context, session.sessionId, id);
  t.is(await count(t.context, session.sessionId), 1);
});

test('a withdrawal that could not be stored is an error, not a promise', async t => {
  const session = await createSession(t.context);
  const id = await submit(t.context, session.sessionId);
  const cache = t.context.module.get(Cache);
  const set = cache.set;
  cache.set = async () => false;
  try {
    await t.throwsAsync(t.context.inbox.withdrawMessage(user.id, id, session));
  } finally {
    cache.set = set;
  }
  await accept(t.context, session.sessionId, id);
  t.is(await count(t.context, session.sessionId), 1);
});
