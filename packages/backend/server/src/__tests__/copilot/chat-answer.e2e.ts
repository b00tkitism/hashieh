import '../../plugins/copilot';

import { randomUUID } from 'node:crypto';
import type { ClientRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import serverNativeModule from '@affine/server-native';
import type { TestFn } from 'ava';
import ava from 'ava';

import { Cache, InternalServerError } from '../../base';
import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { Models } from '../../models';
import { AnswerStates } from '../../plugins/copilot/conversation/answer-state';
import { ChatSessionService } from '../../plugins/copilot/session';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import {
  createCopilotMessage,
  createCopilotSession,
  getHistories,
  sse2array,
} from '../utils/copilot';

type Input = {
  request: {
    messages: { role: string; content: { type: string; text?: string }[] }[];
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
        callTool: (name: string, args: object) => Promise<void>,
        request: Input['request']
      ) => Promise<void>),
  takesPictures: true,
};

const test = ava.serial as TestFn<{ app: TestingApp; restore: () => void }>;

const say = (emit: (event: object) => void) => {
  emit({ type: 'text_delta', text: 'hello' });
  emit({ type: 'done', finish_reason: 'stop' });
};
const isPicture = ({ type }: { type: string }) => type === 'image';
const answersIn = ({ messages }: Input['request']) =>
  messages.filter(({ role }) => role === 'assistant');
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
    let isAborted = false;
    const emit = (event: object) => {
      // Like the native runtime, which only notices it with the next event.
      if (isAborted) throw new Error('aborted');
      callback(null, JSON.stringify(event));
    };
    const end = () => callback(null, '__AFFINE_COPILOT_STREAM_END__');
    const handle = { abort: () => void (isAborted = true) };
    const request = structuredClone((input as Input).request);
    if (!provider.takesPictures && picturesIn(request)) {
      emit({
        type: 'error',
        errorKind: 'setup',
        message: 'no_compatible_target',
      });
      end();
      return handle;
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
        // Every provider refuses this, each in its own words.
        if (answersIn(request).some(({ content }) => !content[0]?.text))
          throw new Error('upstream returned status 400: empty answer');
        if (provider.answer) await provider.answer(emit, callTool, request);
        else say(emit);
      } catch (error) {
        if (!isAborted)
          emit({ type: 'error', message: (error as Error).message });
      }
      end();
    })();
    return handle;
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

async function openChat(app: TestingApp, prompt = 'Chat With AFFiNE AI') {
  const user = await app.signupV1();
  const workspace = await createWorkspace(app);
  const sessionId = await createCopilotSession(
    app,
    workspace.id,
    randomUUID(),
    prompt
  );
  const path = (query: Record<string, string>) =>
    `/api/copilot/chat/${sessionId}/stream-object?${new URLSearchParams(query)}`;
  const ask = async (messageId: string, answerId?: string) => {
    const { text } = await app.GET(
      path({ messageId, ...(answerId && { answerId }) })
    );
    return sse2array(text)
      .filter(({ event }) => event && event !== 'ping')
      .map(({ event, data }) => ({ event, data: JSON.parse(data as string) }));
  };
  /** Returns how the page goes away while the answer is written. */
  const read = async (messageId: string, answerId: string) => {
    const response = app.GET(path({ messageId, answerId }));
    const { promise: isWriting, resolve } = Promise.withResolvers<void>();
    const request = (
      response as unknown as { request(): ClientRequest }
    ).request();
    request.on('response', message =>
      message.on('data', data => {
        if (String(data).includes('text-delta')) resolve();
      })
    );
    response.then(
      () => {},
      () => {}
    );
    await isWriting;
    return (how: 'closes' | 'breaks') => {
      const socket = request.socket!;
      if (how === 'closes') socket.end();
      else socket.resetAndDestroy();
    };
  };
  const retry = () => app.GET(path({ retry: 'true' }));
  const state = async (messageId?: string) => {
    const query = messageId ? `?messageId=${messageId}` : '';
    const path = `/api/copilot/chat/${sessionId}/answer${query}`;
    const { answerId: _answerId, ...answer } = (await app.GET(path)).body;
    return answer;
  };
  const stop = async (answerId: string) =>
    (await app.POST(`/api/copilot/chat/${sessionId}/stop?answerId=${answerId}`))
      .status;
  const keep = async (messageId: string) => {
    const res = await app.POST(
      `/api/copilot/chat/${sessionId}/keep?${new URLSearchParams({ messageId })}`
    );
    return { status: res.status, body: res.body };
  };
  const messages = async () => {
    const [chat] = await getHistories(app, { workspaceId: workspace.id });
    return chat.messages.map(({ role, content }) => [role, content]);
  };
  /** What the page shows of the answers besides their text. */
  const steps = async () => {
    const { currentUser } = await app.gql(
      `query ($workspaceId: String!, $options: QueryChatHistoriesInput) {
        currentUser { copilot(workspaceId: $workspaceId) {
          chats(pagination: { first: 1 }, options: $options) {
            edges { node { messages { streamObjects { type } } } }
          }
        } }
      }`,
      { workspaceId: workspace.id, options: { sessionId, withMessages: true } }
    );
    const [{ node }] = currentUser.copilot.chats.edges;
    return (node.messages as { streamObjects?: { type: string }[] }[]).flatMap(
      ({ streamObjects }) => streamObjects?.map(({ type }) => type) ?? []
    );
  };
  return {
    user,
    workspaceId: workspace.id,
    sessionId,
    ask,
    read,
    retry,
    state,
    stop,
    keep,
    messages,
    steps,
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
  const { sessionId, ask, stop, messages, steps } = await openChat(app);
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
  t.deepEqual(await steps(), ['text-delta']);
  t.is(await isLate.promise, 'refused');
});

test('an answer that was stopped before its first word does not close the chat', async t => {
  const { app } = t.context;
  const { sessionId, ask, stop, messages, steps } = await openChat(app);
  const thought = { type: 'reasoning_delta', text: 'Let me think.' };
  const looked = {
    type: 'tool_result',
    call_id: 'a',
    name: 'doc_search',
    arguments: {},
    output: {},
  };
  for (const [index, event] of [thought, looked].entries()) {
    const answerId = randomUUID();
    provider.answer = async emit => {
      emit(event);
      await stop(answerId);
    };
    await ask(await createCopilotMessage(app, sessionId, 'first'), answerId);
    provider.answer = undefined;
    const next = await createCopilotMessage(app, sessionId, 'second');
    t.is((await ask(next)).at(-1)?.event, 'complete');
    // Only answers with words are sent again.
    t.is(answersIn(chatRequests().at(-1)!).length, index);
  }
  // The person still sees what there was.
  t.deepEqual(await steps(), [
    'reasoning',
    'text-delta',
    'tool-result',
    'text-delta',
  ]);
  t.is((await messages()).length, 8);
});

for (const how of ['closes', 'breaks'] as const) {
  test(`an answer is whole although the connection of its page ${how}`, async t => {
    const { app } = t.context;
    const { sessionId, read, state, messages } = await openChat(app);
    const isGone = Promise.withResolvers<void>();
    provider.answer = async emit => {
      emit({ type: 'text_delta', text: 'until then' });
      await isGone.promise;
      emit({ type: 'text_delta', text: ' and later' });
      emit({ type: 'done', finish_reason: 'stop' });
    };
    const messageId = await createCopilotMessage(app, sessionId, 'first');
    const leave = await read(messageId, randomUUID());
    leave(how);
    await delay(200);
    isGone.resolve();
    while ((await state()).state === 'running') await delay(20);
    t.like(await state(), { state: 'answered' });
    t.deepEqual(await messages(), [
      ['user', 'first'],
      ['assistant', 'until then and later'],
    ]);
  });

  test(`Stop keeps what was written when the connection ${how} first`, async t => {
    const { app } = t.context;
    const { sessionId, read, state, stop, messages } = await openChat(app);
    provider.answer = async emit => {
      emit({ type: 'text_delta', text: 'until then' });
      await delay(60_000, undefined, { ref: false });
    };
    const answerId = randomUUID();
    const messageId = await createCopilotMessage(app, sessionId, 'first');
    const leave = await read(messageId, answerId);
    leave(how);
    await stop(answerId);
    while ((await state()).state === 'running') await delay(20);
    t.like(await state(), { state: 'stopped' });
    t.deepEqual(await messages(), [
      ['user', 'first'],
      ['assistant', 'until then'],
    ]);
  });
}

for (const how of ['closes', 'breaks'] as const) {
  test(`an action ends with its page when the connection ${how}`, async t => {
    const { app } = t.context;
    const { sessionId, read } = await openChat(app, 'Improve writing for it');
    const isLeft = Promise.withResolvers<void>();
    const end = Promise.withResolvers<string>();
    provider.answer = async emit => {
      emit({ type: 'text_delta', text: 'better' });
      await isLeft.promise;
      try {
        const until = Date.now() + 5_000;
        while (Date.now() < until) {
          await delay(20);
          emit({ type: 'text_delta', text: ' words' });
        }
        end.resolve('went on');
      } catch {
        end.resolve('ended');
      }
    };
    const messageId = await createCopilotMessage(app, sessionId, 'some words');
    const leave = await read(messageId, randomUUID());
    leave(how);
    isLeft.resolve();
    // Nobody can read it any more, so it is not paid for any longer.
    t.is(await end.promise, 'ended');
  });
}

test('Stop also ends what a tool asks the model', async t => {
  const { app } = t.context;
  const { sessionId, ask, stop } = await openChat(app);
  const answerId = randomUUID();
  const isEnded = Promise.withResolvers<string>();
  provider.answer = async (emit, callTool, { tools }) => {
    if (tools?.length) {
      await callTool('doc_compose', { title: 'Plan', userPrompt: 'A plan' });
      return;
    }
    emit({ type: 'text_delta', text: 'The plan' });
    await stop(answerId);
    try {
      emit({ type: 'text_delta', text: ' goes on' });
      isEnded.resolve('went on');
    } catch {
      isEnded.resolve('ended');
    }
  };
  await ask(await createCopilotMessage(app, sessionId, 'first'), answerId);
  t.is(await isEnded.promise, 'ended');
});

test('Retry takes the place of an answer that still runs without its page', async t => {
  const { app } = t.context;
  const { sessionId, read, retry, state, messages } = await openChat(app);
  const isAsked = Promise.withResolvers<void>();
  const old = Promise.withResolvers<string>();
  provider.answer = async emit => {
    emit({ type: 'text_delta', text: 'old' });
    await isAsked.promise;
    try {
      emit({ type: 'text_delta', text: ' answer' });
      old.resolve('went on');
    } catch {
      old.resolve('ended');
    }
  };
  const messageId = await createCopilotMessage(app, sessionId, 'first');
  const leave = await read(messageId, randomUUID());
  leave('breaks');
  // Saved too late, it would come back behind the new answer.
  const sessions = app.get(ChatSessionService);
  const { appendTurn } = sessions;
  const isSaved = Promise.withResolvers<void>();
  sessions.appendTurn = async input => {
    sessions.appendTurn = appendTurn;
    await delay(1000);
    try {
      return await sessions.appendTurn(input);
    } finally {
      isSaved.resolve();
    }
  };
  provider.answer = async emit => {
    isAsked.resolve();
    // The old one is not paid for any longer.
    t.is(await old.promise, 'ended');
    say(emit);
  };
  await retry();
  await isSaved.promise;
  t.like(await state(), { state: 'answered' });
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['assistant', 'hello'],
  ]);
});

test('a new question ends an answer that still runs without its page', async t => {
  const { app } = t.context;
  const { sessionId, ask, read, state, messages } = await openChat(app);
  const isAsked = Promise.withResolvers<void>();
  const old = Promise.withResolvers<string>();
  provider.answer = async emit => {
    emit({ type: 'text_delta', text: 'old' });
    await isAsked.promise;
    try {
      emit({ type: 'text_delta', text: ' answer' });
      old.resolve('went on');
    } catch {
      old.resolve('ended');
    }
  };
  const first = await createCopilotMessage(app, sessionId, 'first');
  const leave = await read(first, randomUUID());
  leave('breaks');
  const second = await createCopilotMessage(app, sessionId, 'second');
  t.like(await state(), { messageId: first, state: 'running' });

  // Neither ends the old answer, because nothing takes its place.
  await ask(second, 'not-an-id');
  await app.GET(
    `/api/copilot/chat/${sessionId}/stream-object?messageId=${second}&profileId=one`
  );
  t.like(await state(), { messageId: first, state: 'running' });

  let request: Input['request'] | undefined;
  provider.answer = async (emit, _callTool, input) => {
    if (input.tools?.length) {
      request = input;
      isAsked.resolve();
      // The old one is not paid for any longer.
      t.is(await old.promise, 'ended');
    }
    say(emit);
  };
  await ask(second);
  t.like(await state(), { messageId: second, state: 'answered' });
  t.deepEqual(
    answersIn(request!).map(({ content }) => content[0].text),
    ['old']
  );
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['assistant', 'old'],
    ['user', 'second'],
    ['assistant', 'hello'],
  ]);
});

test('a chat writes one answer at a time', async t => {
  const { app } = t.context;
  const { sessionId, ask, retry, state, messages } = await openChat(app);
  const gate = Promise.withResolvers<void>();
  let entered = 0;
  let whole = 0;
  provider.answer = async (emit, _callTool, { tools }) => {
    if (tools?.length) {
      emit({ type: 'text_delta', text: 'one ' });
      entered++;
      await gate.promise;
    }
    say(emit);
    if (tools?.length) whole++;
  };
  const messageId = await createCopilotMessage(app, sessionId, 'first');
  const answerId = randomUUID();
  const asked = [ask(messageId, answerId), ask(messageId, answerId)];
  while (!chatRequests().length) await delay(20);
  const refused = await Promise.race(asked);
  t.is(refused[0].event, 'error');
  t.is((await ask(messageId))[0].event, 'error');
  t.like(await state(messageId), { accepted: true, state: 'running' });
  t.is(chatRequests().length, 1);

  // A request starts when it is waited for.
  let settled = 0;
  const retries = [1, 2, 3].map(async () => {
    await retry();
    settled++;
  });
  while (
    (await state()).messageId ||
    entered < 2 ||
    settled < retries.length - 1
  ) {
    await delay(20);
  }
  gate.resolve();
  await Promise.all([...asked, ...retries]);
  t.is(whole, 1);
  t.like(await state(), { state: 'answered' });
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['assistant', 'one hello'],
  ]);
});

test('Stop does not wait for Redis', async t => {
  const { app } = t.context;
  const answers = app.get(AnswerStates);
  const cache = app.get(Cache);
  const answerId = randomUUID();
  const { signal, follow } = await answers.start(
    'user',
    'chat',
    undefined,
    answerId
  );
  const { set } = cache;
  const isBack = Promise.withResolvers<boolean>();
  cache.set = () => isBack.promise;
  const stopped = answers.stop('user', 'chat', answerId);
  cache.set = set;
  t.true(signal.aborted);
  isBack.resolve(true);
  await stopped;
  for await (const _ of follow((async function* () {})()));
});

test('Stop fails when Redis does not store it', async t => {
  const { app } = t.context;
  const answers = app.get(AnswerStates);
  const cache = app.get(Cache);
  const { set } = cache;
  cache.set = async () => false;
  try {
    await t.throwsAsync(answers.stop('user', 'chat', randomUUID()), {
      instanceOf: InternalServerError,
    });
  } finally {
    cache.set = set;
  }
});

test('keep persists a stopped question without calling the provider or disturbing a running answer', async t => {
  const { app } = t.context;
  const { user, sessionId, ask, state, keep, messages } = await openChat(app);
  const first = await createCopilotMessage(app, sessionId, 'kept question');

  // Persists the question without touching any AI provider, and is idempotent.
  t.deepEqual(await keep(first), { status: 200, body: { status: 'kept' } });
  t.deepEqual(await keep(first), { status: 200, body: { status: 'kept' } });
  t.is(provider.requests.length, 0);
  t.like(await state(first), { accepted: true, state: 'stopped' });
  t.deepEqual(await messages(), [['user', 'kept question']]);

  // Unknown or withdrawn messages report gone, invalid ids report 400.
  t.deepEqual(await keep(randomUUID()), {
    status: 200,
    body: { status: 'gone' },
  });
  t.is((await keep('')).status, 400);
  t.is((await keep('a\0b')).status, 400);

  // Another user's session reports missing, never 404.
  await app.signupV1();
  t.deepEqual(await keep(first), {
    status: 200,
    body: { status: 'missing' },
  });
  await app.switchUser(user);

  // Keeping another message never interrupts a concurrent running answer.
  const gate = Promise.withResolvers<void>();
  provider.answer = async emit => {
    emit({ type: 'text_delta', text: 'still' });
    await gate.promise;
    emit({ type: 'text_delta', text: ' running' });
    emit({ type: 'done', finish_reason: 'stop' });
  };
  const running = await createCopilotMessage(app, sessionId, 'running one');
  const asked = ask(running);
  while (!chatRequests().length) await delay(20);
  t.like(await state(running), { accepted: true, state: 'running' });

  const parked = await createCopilotMessage(app, sessionId, 'parked one');
  t.deepEqual(await keep(parked), { status: 200, body: { status: 'kept' } });
  t.like(await state(running), { accepted: true, state: 'running' });
  gate.resolve();
  t.is((await asked).at(-1)?.event, 'complete');
  t.like(await state(running), { accepted: true, state: 'answered' });
});

test('late keep never overwrites a failed retry or a newer turn, and invalid attachments return gone', async t => {
  const { app } = t.context;
  const { sessionId, ask, retry, state, keep, messages } = await openChat(app);
  const first = await createCopilotMessage(app, sessionId, 'first');
  t.deepEqual(await keep(first), { status: 200, body: { status: 'kept' } });
  t.like(await state(first), { accepted: true, state: 'stopped' });

  // A failed retry sets state='failed' with messageId=undefined.
  provider.answer = async () => {
    throw new Error('upstream returned status 500: provider down');
  };
  await retry();
  t.like(await state(), { state: 'failed' });
  t.is((await state()).messageId, undefined);

  // Late idempotent /keep on `first` must NOT overwrite the failed retry state.
  t.deepEqual(await keep(first), { status: 200, body: { status: 'kept' } });
  t.like(await state(), { state: 'failed' });

  // A newer Q2 is answered; late /keep on Q1 must NOT overwrite Q2's answered state.
  provider.answer = undefined;
  const second = await createCopilotMessage(app, sessionId, 'second');
  await ask(second);
  t.like(await state(second), { accepted: true, state: 'answered' });
  t.deepEqual(await keep(first), { status: 200, body: { status: 'kept' } });
  t.like(await state(second), { accepted: true, state: 'answered' });

  // Permanent invalid attachment in /keep returns gone (never 500) and never bricks the chat.
  const badAttachment = await createCopilotMessage(app, sessionId, 'bad file', [
    'gs:///missing-bucket/file.png',
  ]);
  t.deepEqual(await keep(badAttachment), {
    status: 200,
    body: { status: 'gone' },
  });
  const third = await createCopilotMessage(app, sessionId, 'third');
  t.is((await ask(third)).at(-1)?.event, 'complete');
  t.deepEqual(await messages(), [
    ['user', 'first'],
    ['user', 'second'],
    ['assistant', 'hello'],
    ['user', 'third'],
    ['assistant', 'hello'],
  ]);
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
