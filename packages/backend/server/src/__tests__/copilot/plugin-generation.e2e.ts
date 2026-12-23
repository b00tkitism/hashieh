import '../../plugins/copilot';

import { once } from 'node:events';
import { get, type IncomingMessage } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import { createCopilotSessionMutation } from '@affine/graphql';
import serverNativeModule from '@affine/server-native';
import { PrismaClient } from '@prisma/client';
import type { ExecutionContext, TestFn } from 'ava';
import ava from 'ava';

import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { Models } from '../../models';
import { ChatSessionService } from '../../plugins/copilot/session';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import {
  chatWithStreamObject,
  createCopilotMessage,
  getHistories,
  sse2array,
} from '../utils/copilot';

type ProviderEvent = { type: string; [key: string]: unknown };

const chatPrompt = 'Chat With AFFiNE AI';
const secret = 'Synthetic note excerpt';
const answer = (finish_reason?: string): ProviderEvent[] => [
  { type: 'text_delta', text: 'draft' },
  { type: 'done', finish_reason },
];

/** Replaces the native provider boundary, so that every model call is seen. */
const provider = {
  calls: [] as { slot: string; request: string }[],
  events: answer('stop'),
  hang: false,
  aborted: 0,
  source: 'affine_cloud' as 'affine_cloud' | 'server' | 'local',
};

const test = ava.serial as TestFn<{
  app: TestingApp;
  db: PrismaClient;
  models: Models;
  restore: () => void;
}>;

test.before(async t => {
  const prototype = serverNativeModule.BackendRuntime.prototype;
  const { executeCopilotStream, assertCopilotRoute } = prototype;
  prototype.assertCopilotRoute = async () => ({
    source: provider.source,
    provider: 'openai',
  });
  prototype.executeCopilotStream = async (input, _steps, callback) => {
    const { slot, request } = input as { slot: string; request: unknown };
    provider.calls.push({ slot, request: JSON.stringify(request) });
    const end = () => callback(null, '__AFFINE_COPILOT_STREAM_END__');
    const events = slot === 'chat.default' ? provider.events : answer('stop');
    for (const event of events) callback(null, JSON.stringify(event));
    if (!provider.hang) end();
    return {
      abort() {
        provider.aborted++;
        end();
      },
    };
  };
  const app = await createTestingApp();
  t.context = {
    app,
    db: app.get(PrismaClient),
    models: app.get(Models),
    restore: () => {
      Object.assign(prototype, { executeCopilotStream, assertCopilotRoute });
    },
  };
});

test.beforeEach(async t => {
  const { app } = t.context;
  await app.initTestingDB();
  await app.get(BackendRuntimeProvider).activateWorkspaceLifecycleV1();
  Object.assign(provider, {
    calls: [],
    events: answer('stop'),
    hang: false,
    aborted: 0,
    source: 'affine_cloud',
  });
});

test.after.always(async t => {
  t.context.restore?.();
  await t.context.app?.close();
});

async function prepare({ context: { app } }: ExecutionContext<any>) {
  const user = await app.signupV1();
  const workspace = await createWorkspace(app);
  const session = async (options: { ephemeral?: boolean } = {}) => {
    const { createCopilotSession } = await app.gql({
      query: createCopilotSessionMutation,
      variables: {
        options: {
          workspaceId: workspace.id,
          promptName: chatPrompt,
          pinned: false,
          reuseLatestChat: false,
          ...options,
        },
      },
    });
    return createCopilotSession;
  };
  return { user, workspace, session };
}

function endpoint(sessionId: string, messageId: string) {
  return `/api/copilot/chat/${sessionId}/plugin-stream?messageId=${messageId}`;
}

async function generate(app: TestingApp, sessionId: string) {
  const messageId = await createCopilotMessage(app, sessionId, secret);
  const response = await app.GET(endpoint(sessionId, messageId)).expect(200);
  return sse2array(response.text)
    .filter(({ event }) => event && event !== 'ping')
    .map(({ event, data }) => ({ event, data: JSON.parse(data) }));
}

/** Starts a generation that hangs after its first text. */
async function connect(app: TestingApp, sessionId: string) {
  provider.events = answer('stop').slice(0, 1);
  provider.hang = true;
  const messageId = await createCopilotMessage(app, sessionId, secret);
  const path = endpoint(sessionId, messageId);
  const { Cookie } = (
    app.GET(path) as unknown as { header: { Cookie: string[] } }
  ).header;
  const request = get(app.url() + path, {
    headers: { cookie: Cookie.join('; ') },
  });
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  for await (const chunk of response.iterator({ destroyOnReturn: false })) {
    if (String(chunk).includes('draft')) break;
  }
  return request;
}

async function eventually(check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return true;
    await delay(50);
  }
  return false;
}

test('a plugin learns why its generation ended', async t => {
  const { app } = t.context;
  const { session } = await prepare(t);
  const refusal = { type: 'refusal_delta', text: 'private refusal' };
  for (const [events, finishReason] of [
    [answer('stop'), 'stop'],
    [answer('length'), 'length'],
    [answer('content_filter'), 'filtered'],
    [answer('refusal'), 'filtered'],
    [answer('safety'), 'filtered'],
    [[refusal, { type: 'done', finish_reason: 'stop' }], 'filtered'],
    [[...answer('stop').slice(0, 1), refusal], 'filtered'],
    [answer('error'), 'interrupted'],
    [answer(), 'interrupted'],
    [answer().slice(0, 1), 'interrupted'],
  ] as const) {
    provider.events = [...events];
    const result = await generate(app, await session());
    t.deepEqual(result.at(-1), {
      event: 'complete',
      data: { version: 1, finishReason },
    });
    t.notRegex(JSON.stringify(result), /private refusal/);
  }
});

test('a plugin generation calls the model once and leaves nothing behind', async t => {
  const { app, db, models } = t.context;
  const { user, workspace, session } = await prepare(t);
  const sessionId = await session();
  t.deepEqual(await generate(app, sessionId), [
    { event: 'message', data: { type: 'text-delta', textDelta: 'draft' } },
    { event: 'complete', data: { version: 1, finishReason: 'stop' } },
  ]);
  t.is(await db.aiSessionMessage.count({ where: { sessionId } }), 0);
  t.deepEqual(await getHistories(app, { workspaceId: workspace.id }), []);
  // It still counts against the quota, although its text is gone.
  t.is(await models.copilotSession.countUserMessages(user.id), 1);

  t.deepEqual(await models.copilotSession.toBeGenerateTitle(), []);
  await delay(300);
  t.deepEqual(
    provider.calls.map(({ slot }) => slot),
    ['chat.default']
  );

  // The session cannot be used twice.
  await t.throwsAsync(createCopilotMessage(app, sessionId, secret));
});

test('an ordinary chat still gets a title and keeps its messages', async t => {
  const { app, db } = t.context;
  const { session } = await prepare(t);
  const sessionId = await session();
  const messageId = await createCopilotMessage(app, sessionId, 'question');
  await chatWithStreamObject(app, sessionId, messageId);
  t.true(
    await eventually(async () => {
      const stored = await db.aiSession.findUnique({
        where: { id: sessionId },
      });
      return stored?.title === 'draft';
    })
  );
  t.deepEqual(
    provider.calls.map(({ slot }) => slot),
    ['chat.default', 'prompt.text']
  );
  t.is(await db.aiSessionMessage.count({ where: { sessionId } }), 2);

  // The plugin endpoint neither answers in a used chat nor removes it.
  const result = await generate(app, sessionId);
  t.deepEqual(result, [{ event: 'error', data: { status: 404 } }]);
  t.is(await db.aiSessionMessage.count({ where: { sessionId } }), 2);
  t.is(provider.calls.length, 2);
});

test('a lost connection leaves no plugin messages behind', async t => {
  const { app, db } = t.context;
  const { workspace, session } = await prepare(t);
  const sessionId = await session();
  (await connect(app, sessionId)).destroy();
  t.true(await eventually(async () => provider.aborted > 0));
  t.true(
    await eventually(
      async () => !(await db.aiSessionMessage.count({ where: { sessionId } }))
    )
  );
  t.deepEqual(await getHistories(app, { workspaceId: workspace.id }), []);
  t.is(provider.calls.length, 1);
});

test('only a hosted generation counts against the quota, also if it is cancelled', async t => {
  const { app, db, models } = t.context;
  const { user, workspace, session } = await prepare(t);
  const count = () => models.copilotSession.countUserMessages(user.id);
  const settled = (sessionId: string) =>
    eventually(
      async () =>
        !(await db.aiSessionMessage.count({ where: { sessionId } })) &&
        !!(await db.aiSession.findUnique({ where: { id: sessionId } }))
          ?.deletedAt
    );
  const cleanup = (sessionId: string) =>
    app.get(ChatSessionService).cleanup({
      userId: user.id,
      workspaceId: workspace.id,
      docId: undefined,
      sessionIds: [sessionId],
    });

  for (const source of ['local', 'server'] as const) {
    provider.source = source;
    // No request reports usage, because a cancelled one does not either.
    provider.hang = false;
    provider.events = answer('stop');
    await generate(app, await session());
    t.is(await count(), 0, `${source} completed`);

    provider.events = [{ type: 'error', message: 'synthetic' }];
    await generate(app, await session());
    t.is(await count(), 0, `${source} failed`);

    const cancelled = await session();
    const request = await connect(app, cancelled);
    t.is(await count(), 0, `${source} running`);
    request.destroy();
    t.true(await settled(cancelled));
    t.is(await count(), 0, `${source} cancelled`);

    // The app deletes the session itself, before or after the server does.
    const cleaned = await session();
    const other = await connect(app, cleaned);
    await cleanup(cleaned);
    t.is(await count(), 0, `${source} deleted by the app`);
    const aborted = provider.aborted;
    other.destroy();
    t.true(await eventually(async () => provider.aborted > aborted));
    t.is(await count(), 0);
  }

  provider.source = 'affine_cloud';
  const hosted = await session();
  (await connect(app, hosted)).destroy();
  t.true(await settled(hosted));
  t.is(await count(), 1);
});

test('a failed generation leaves no plugin messages behind', async t => {
  const { app, db } = t.context;
  const { session } = await prepare(t);
  provider.events = [
    { type: 'text_delta', text: 'dra' },
    { type: 'error', message: 'synthetic provider response' },
  ];
  const sessionId = await session();
  const result = await generate(app, sessionId);
  t.deepEqual(result.at(-1), { event: 'error', data: { status: 500 } });
  t.is(await db.aiSessionMessage.count({ where: { sessionId } }), 0);
});

test('a session created for a plugin is never listed, titled or reused', async t => {
  const { app, models } = t.context;
  const { user, workspace, session } = await prepare(t);
  const sessionId = await session({ ephemeral: true });
  for (const action of [undefined, true, false]) {
    const options = { action };
    t.deepEqual(
      await getHistories(app, { workspaceId: workspace.id, options }),
      []
    );
    t.is(
      await models.copilotSession.count({
        userId: user.id,
        workspaceId: workspace.id,
        action,
      }),
      0
    );
  }
  const reused = await app.get(ChatSessionService).create({
    userId: user.id,
    workspaceId: workspace.id,
    docId: null,
    promptName: chatPrompt,
    pinned: false,
    reuseLatestChat: true,
  });
  t.not(reused, sessionId);
  const result = await generate(app, sessionId);
  t.is(result.at(-1)?.data.finishReason, 'stop');
});
