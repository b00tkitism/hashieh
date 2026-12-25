import '../../plugins/copilot';

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import serverNativeModule from '@affine/server-native';
import type { TestFn } from 'ava';
import ava from 'ava';

import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { Models } from '../../models';
import { AnswerStates } from '../../plugins/copilot/conversation/answer-state';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import {
  createCopilotMessage,
  createCopilotSession,
  getHistories,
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
  const user = await app.signupV1();
  const workspace = await createWorkspace(app);
  const sessionId = await createCopilotSession(
    app,
    workspace.id,
    randomUUID(),
    'Chat With AFFiNE AI'
  );
  const ask = async (messageId: string, answerId?: string) => {
    const id = answerId ? `&answerId=${answerId}` : '';
    const { text } = await app.GET(
      `/api/copilot/chat/${sessionId}/stream-object?messageId=${messageId}${id}`
    );
    return sse2array(text)
      .filter(({ event }) => event && event !== 'ping')
      .map(({ event, data }) => ({ event, data: JSON.parse(data as string) }));
  };
  const state = async (messageId?: string) => {
    const query = messageId ? `?messageId=${messageId}` : '';
    const path = `/api/copilot/chat/${sessionId}/answer${query}`;
    const { answerId: _answerId, ...answer } = (await app.GET(path)).body;
    return answer;
  };
  const stop = async (answerId: string) =>
    (await app.POST(`/api/copilot/chat/${sessionId}/stop?answerId=${answerId}`))
      .status;
  const messages = async () => {
    const [chat] = await getHistories(app, { workspaceId: workspace.id });
    return chat.messages.map(({ role, content }) => [role, content]);
  };
  return {
    user,
    workspaceId: workspace.id,
    sessionId,
    ask,
    state,
    stop,
    messages,
  };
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

test('only the person can stop an answer, and what was written stays', async t => {
  const { app } = t.context;
  const { user, sessionId, ask, state, stop, messages } = await openChat(app);
  const gate = Promise.withResolvers<void>();
  const isLate = Promise.withResolvers<void>();
  provider.answer = async (emit, callTool) => {
    emit({ type: 'text_delta', text: 'until then' });
    // From here on the provider is silent.
    await gate.promise;
    emit({ type: 'text_delta', text: ' and later' });
    await callTool('doc_search', { query: 'plan' }).catch(() => {});
    isLate.resolve();
  };
  const answerId = randomUUID();
  const messageId = await createCopilotMessage(app, sessionId, 'first');
  const asked = ask(messageId, answerId);
  while (!chatRequests().length) await delay(20);
  await app.signupV1();
  t.is(await stop(answerId), 204);
  await app.switchUser(user);
  t.like(await state(), { state: 'running' });

  t.is(await stop(answerId), 204);
  // The page that asked ends like after a whole answer.
  t.deepEqual(await asked, [
    { event: 'message', data: { type: 'text-delta', textDelta: 'until then' } },
    { event: 'complete', data: { version: 1 } },
  ]);
  const stopped = { accepted: true, messageId, state: 'stopped' };
  t.deepEqual(await state(messageId), stopped);
  gate.resolve();
  await isLate.promise;
  // Pressed twice, and after the end.
  t.is(await stop(answerId), 204);
  t.deepEqual(await state(messageId), stopped);
  const written = [
    ['user', 'first'],
    ['assistant', 'until then'],
  ];
  t.deepEqual(await messages(), written);

  provider.answer = undefined;
  await ask(await createCopilotMessage(app, sessionId, 'second'));
  t.deepEqual(await messages(), [
    ...written,
    ['user', 'second'],
    ['assistant', 'hello'],
  ]);
  t.is(await stop('not-an-id'), 400);
});

test('a question whose answer was stopped before it arrived is kept and not answered', async t => {
  const { app } = t.context;
  const { sessionId, ask, state, stop, messages } = await openChat(app);
  const messageId = await createCopilotMessage(app, sessionId, 'first');
  const answerId = randomUUID();
  await stop(answerId);
  t.deepEqual(await ask(messageId, answerId), [
    { event: 'complete', data: { version: 1 } },
  ]);
  t.is(provider.requests.length, 0);
  t.like(await state(messageId), { accepted: true, state: 'stopped' });
  t.deepEqual(await messages(), [['user', 'first']]);
  // Retry is another answer.
  await ask(messageId, randomUUID());
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['assistant', 'hello'],
  ]);
});

test('no tool starts after Stop, and one that was running leaves no trace', async t => {
  const { app } = t.context;
  const { sessionId, ask, stop, messages } = await openChat(app);
  const answerId = randomUUID();
  const isLate = Promise.withResolvers<unknown>();
  provider.answer = async (emit, callTool) => {
    emit({ type: 'text_delta', text: 'I look.' });
    emit({
      type: 'tool_call',
      call_id: 'a',
      name: 'doc_search',
      arguments: {},
    });
    await stop(answerId);
    // The runtime would end here. If it did not, the tool would still refuse.
    isLate.resolve(
      callTool('doc_search', { query: 'plan' }).then(
        () => 'ran',
        () => 'refused'
      )
    );
  };
  const asked = await ask(
    await createCopilotMessage(app, sessionId, 'first'),
    answerId
  );
  t.is(asked.at(-1)?.event, 'complete');
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['assistant', 'I look.'],
  ]);
  t.is(await isLate.promise, 'refused');
});

test('Stop reaches the server that writes the answer', async t => {
  const { app } = t.context;
  const other = await createTestingApp();
  try {
    const answerId = randomUUID();
    const { signal, follow } = await other
      .get(AnswerStates)
      .start('user', 'chat', undefined, answerId);
    await app.get(AnswerStates).stop('somebody', 'chat', answerId);
    await app.get(AnswerStates).stop('user', 'chat', randomUUID());
    await delay(500);
    t.false(signal.aborted);
    await app.get(AnswerStates).stop('user', 'chat', answerId);
    while (!signal.aborted) await delay(20);
    for await (const _ of follow((async function* () {})()));
    t.like(await app.get(AnswerStates).get('user', 'chat'), {
      state: 'stopped',
    });
  } finally {
    await other.close();
  }
});

test('ids that nobody has are refused before anything is kept', async t => {
  const { app } = t.context;
  const { sessionId, ask, state } = await openChat(app);
  const answer = (path: string) =>
    app.GET(`/api/copilot/chat/${path}`).then(({ status }) => status);
  t.is(await answer(`${sessionId}/answer?messageId=a%00b`), 400);
  t.is(await answer(`a%00b/answer?messageId=a`), 400);
  await app.signupV1();
  t.is((await ask('message'))[0].event, 'error');
  t.deepEqual(await state(), {});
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
