import '../../plugins/copilot';

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import serverNativeModule from '@affine/server-native';
import type { TestFn } from 'ava';
import ava from 'ava';

import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { Models } from '../../models';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import {
  createCopilotMessage,
  createCopilotSession,
  sse2array,
} from '../utils/copilot';

type Input = {
  request: {
    messages: { content: { type: string }[] }[];
    tools?: unknown[];
  };
};

/** Replaces the native provider boundary, so that every model call is seen. */
const provider = {
  requests: [] as Input['request'][],
  answer: undefined as
    | undefined
    | ((
        emit: (event: object) => void,
        callTool: (name: string, args: object) => Promise<void>
      ) => Promise<void>),
  takesPictures: true,
};

const test = ava.serial as TestFn<{ app: TestingApp; restore: () => void }>;

const say = (emit: (event: object) => void) => {
  emit({ type: 'text_delta', text: 'hello' });
  emit({ type: 'done', finish_reason: 'stop' });
};
const isPicture = ({ type }: { type: string }) => type === 'image';
const picturesIn = ({ messages }: Input['request']) =>
  messages.flatMap(({ content }) => content).filter(isPicture).length;
/** The model is asked for a title, too. */
const chatRequests = () =>
  provider.requests.filter(({ tools }) => tools?.length);

test.before(async t => {
  const prototype = serverNativeModule.BackendRuntime.prototype;
  const { executeCopilotStream, assertCopilotRoute } = prototype;
  prototype.assertCopilotRoute = async () => ({
    source: 'affine_cloud',
    provider: 'openai',
  });
  prototype.executeCopilotStream = async (
    input,
    _steps,
    callback,
    toolCallback
  ) => {
    const emit = (event: object) => callback(null, JSON.stringify(event));
    const end = () => callback(null, '__AFFINE_COPILOT_STREAM_END__');
    const request = structuredClone((input as Input).request);
    if (!provider.takesPictures && picturesIn(request)) {
      emit({
        type: 'error',
        errorKind: 'setup',
        message: 'no_compatible_target',
      });
      end();
      return { abort: end };
    }
    provider.requests.push(request);
    void (async () => {
      try {
        const callTool = async (name: string, args: object) => {
          await toolCallback(
            null,
            JSON.stringify({ callId: randomUUID(), name, args })
          );
          // The native loop sends the result to the model.
          provider.requests.push(request);
        };
        if (provider.answer) await provider.answer(emit, callTool);
        else say(emit);
      } catch (error) {
        emit({ type: 'error', message: (error as Error).message });
      }
      end();
    })();
    return { abort: end };
  };
  t.context = {
    app: await createTestingApp(),
    restore: () =>
      Object.assign(prototype, { executeCopilotStream, assertCopilotRoute }),
  };
});

test.beforeEach(async t => {
  const { app } = t.context;
  await app.initTestingDB();
  await app.get(BackendRuntimeProvider).activateWorkspaceLifecycleV1();
  Object.assign(provider, {
    requests: [],
    answer: undefined,
    takesPictures: true,
  });
});

test.after.always(async t => {
  t.context.restore?.();
  await t.context.app?.close();
});

async function openChat(app: TestingApp) {
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const sessionId = await createCopilotSession(
    app,
    workspace.id,
    randomUUID(),
    'Chat With AFFiNE AI'
  );
  const ask = async (messageId: string) => {
    const { text } = await app.GET(
      `/api/copilot/chat/${sessionId}/stream-object?messageId=${messageId}`
    );
    return sse2array(text)
      .filter(({ event }) => event && event !== 'ping')
      .map(({ event, data }) => ({ event, data: JSON.parse(data as string) }));
  };
  const state = async (messageId?: string) => {
    const query = messageId ? `?messageId=${messageId}` : '';
    const path = `/api/copilot/chat/${sessionId}/answer${query}`;
    return (await app.GET(path)).body;
  };
  return { workspaceId: workspace.id, sessionId, ask, state };
}

const picture = `data:image/png;base64,${Buffer.from('image').toString('base64')}`;

test('a page that was reloaded can ask how its answer goes', async t => {
  const { app } = t.context;
  const { sessionId, ask, state } = await openChat(app);
  t.deepEqual(await state(), {});

  const messageId = await createCopilotMessage(app, sessionId, 'first');
  t.deepEqual(await state(messageId), { accepted: false });
  const gate = Promise.withResolvers<void>();
  provider.answer = async emit => {
    emit({ type: 'text_delta', text: 'he' });
    await gate.promise;
    say(emit);
  };
  const asked = ask(messageId);
  while (!provider.requests.length) await delay(20);
  t.deepEqual(await state(messageId), {
    accepted: true,
    messageId,
    state: 'running',
  });
  gate.resolve();
  await asked;
  t.deepEqual(await state(messageId), {
    accepted: true,
    messageId,
    state: 'answered',
  });

  const next = await createCopilotMessage(app, sessionId, 'second');
  provider.answer = async () => {
    throw new Error('upstream returned status 401: Your key sk-secret is bad');
  };
  const [{ event, data }] = await ask(next);
  t.is(event, 'error');
  t.is(data.data.kind, 'key');
  const failed = await state(next);
  t.like(failed, { accepted: true, messageId: next, state: 'failed' });
  // The same reason as the page that asked was told.
  t.deepEqual({ ...failed.error, requestId: 0 }, { ...data, requestId: 0 });
  t.notRegex(JSON.stringify(failed), /secret/);

  await app.signupV1();
  t.deepEqual(await state(), {});
  t.is((await state(messageId)).status, 404);
});

test('an answer ends with its workspace and its chat never becomes a personal one', async t => {
  const { app } = t.context;
  const { workspaceId, sessionId, ask, state } = await openChat(app);
  provider.answer = async (_emit, callTool) => {
    await callTool('doc_search', { query: 'plan' });
    await app.get(Models).workspace.delete(workspaceId);
    for (let step = 0; step < 5; step++) {
      await callTool('doc_search', { query: 'plan' });
    }
  };
  const events = await ask(
    await createCopilotMessage(app, sessionId, 'What is the plan?')
  );
  t.is(events.at(-1)?.event, 'error');
  // The question and the result of the tool before the workspace was deleted.
  t.is(chatRequests().length, 2);
  t.is((await state()).state, 'failed');
  await t.throwsAsync(createCopilotMessage(app, sessionId, 'And now?'));
});

test('a model without pictures answers from the text of the selection', async t => {
  const { app } = t.context;
  provider.takesPictures = false;
  const { sessionId, ask } = await openChat(app);
  const answered = [
    { event: 'message', data: { type: 'text-delta', textDelta: 'hello' } },
    { event: 'complete', data: { version: 1 } },
  ];
  const shape = await createCopilotMessage(
    app,
    sessionId,
    'What is this?',
    [picture],
    undefined,
    undefined,
    { selectedSnapshot: '{"text":"Launch"}' }
  );
  t.deepEqual(await ask(shape), [
    {
      event: 'message',
      data: { type: 'notice', notice: 'pictures-left-out' },
    },
    ...answered,
  ]);
  t.regex(JSON.stringify(chatRequests()), /Launch/);

  // A picture that nothing else describes is what the question is about.
  const photo = await createCopilotMessage(app, sessionId, 'Who is it?', [
    picture,
  ]);
  const [refused] = await ask(photo);
  t.is(refused.data.data.kind, 'pictures');
  t.is(chatRequests().length, 1);

  const next = await createCopilotMessage(app, sessionId, 'Say hello');
  t.deepEqual(await ask(next), answered);
  t.is(picturesIn(chatRequests()[1]), 0);

  provider.takesPictures = true;
  await ask(await createCopilotMessage(app, sessionId, 'And now?'));
  t.is(picturesIn(chatRequests()[2]), 2);
});
