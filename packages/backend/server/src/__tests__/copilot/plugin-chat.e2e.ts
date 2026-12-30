import '../../plugins/copilot';

import { once } from 'node:events';
import { type IncomingMessage, request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

import serverNativeModule from '@affine/server-native';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@prisma/client';
import type { TestFn } from 'ava';
import ava from 'ava';

import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { Models } from '../../models';
import { configureBodyParsers } from '../../server';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import { sse2array } from '../utils/copilot';

type ProviderEvent = { type: string; [key: string]: unknown };

const path = '/api/copilot/plugins/generate';
const usage = {
  prompt_tokens: 12,
  completion_tokens: 3,
  total_tokens: 15,
  cached_tokens: 4,
};
const say = (...parts: string[]): ProviderEvent[] => [
  ...parts.map(text => ({ type: 'text_delta', text })),
  { type: 'done', finish_reason: 'stop', usage },
];
const find = {
  name: 'find',
  description: 'Find notes.',
  parameters: {
    type: 'object',
    properties: { word: { type: 'string', maxLength: 20 } },
    required: ['word'],
    additionalProperties: false,
  },
};

/** Replaces the native provider boundary, so that every model call is seen. */
const provider = {
  calls: [] as { slot: string; steps: number; request: any }[],
  events: say('draft'),
  hang: false,
  aborted: 0,
  source: 'affine_cloud' as 'affine_cloud' | 'local',
  refuse: undefined as string | undefined,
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
  prototype.assertCopilotRoute = async () => {
    if (provider.refuse) throw new Error(provider.refuse);
    return { source: provider.source, provider: 'openai' };
  };
  prototype.executeCopilotStream = async (input, steps, callback) => {
    const { slot, request } = input as { slot: string; request: unknown };
    provider.calls.push({
      slot,
      steps,
      request: JSON.parse(JSON.stringify(request)),
    });
    const end = () => callback(null, '__AFFINE_COPILOT_STREAM_END__');
    for (const event of provider.events) callback(null, JSON.stringify(event));
    if (!provider.hang) end();
    return {
      abort() {
        provider.aborted++;
        end();
      },
    };
  };
  const app = await createTestingApp({
    // The real limits, since files are larger than ordinary requests.
    tapApp: app => configureBodyParsers(app as NestExpressApplication, ''),
  });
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
    events: say('draft'),
    hang: false,
    aborted: 0,
    source: 'affine_cloud',
    refuse: undefined,
  });
});

test.after.always(async t => {
  t.context.restore?.();
  await t.context.app?.close();
});

async function send(app: TestingApp, body: object) {
  const response = await app.POST(path).send(body);
  if (response.status !== 200) return { status: response.status, events: [] };
  const events = sse2array(response.text)
    .filter(({ event }) => event && event !== 'ping')
    .map(({ event, data }) => ({ event, data: JSON.parse(data) }));
  const [first] = events;
  return {
    status: first?.event === 'error' ? (first.data.status as number) : 200,
    events,
  };
}

test('one request sends a whole conversation and keeps nothing of it', async t => {
  const { app, db, models } = t.context;
  const user = await app.signupV1();
  const workspace = await createWorkspace(app);
  const image = Buffer.from('image').toString('base64');
  const { status, events } = await send(app, {
    workspaceId: workspace.id,
    instructions: 'Speak like the plugin wants.',
    messages: [
      {
        role: 'user',
        text: 'Synthetic question',
        files: [{ mimeType: 'image/png', data: image }],
      },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'c1', name: 'find', input: { word: 'plan' } }],
      },
      { role: 'tool', toolCallId: 'c1', text: 'nothing', isError: true },
    ],
    tools: [find],
  });
  t.is(status, 200);
  t.deepEqual(events, [
    { event: 'message', data: { type: 'text-delta', textDelta: 'draft' } },
    {
      event: 'complete',
      data: {
        version: 1,
        finishReason: 'stop',
        usage: { inputTokens: 12, outputTokens: 3, cachedInputTokens: 4 },
      },
    },
  ]);
  t.is(provider.calls.length, 1);
  const [{ slot, steps, request }] = provider.calls;
  t.is(slot, 'chat.default');
  // The plugin runs the tools, so the server must not loop.
  t.is(steps, 0);
  const [system, ...messages] = request.messages;
  t.is(system.role, 'system');
  t.true(system.content[0].text.endsWith('Speak like the plugin wants.'));
  t.notRegex(JSON.stringify(request), /AFFiNE|humorous|copilot/i);
  t.deepEqual(messages, [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Synthetic question' },
        { type: 'image', source: { data: image, media_type: 'image/png' } },
      ],
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          call_id: 'c1',
          name: 'find',
          arguments: { word: 'plan' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          call_id: 'c1',
          output: 'nothing',
          is_error: true,
        },
      ],
    },
  ]);
  t.deepEqual(
    request.tools.map(({ name }: { name: string }) => name),
    ['find']
  );
  t.is(await db.aiSessionMessage.count(), 0);
  t.is(await models.copilotSession.countUserMessages(user.id), 1);
  t.truthy((await db.aiSession.findFirst())?.deletedAt);

  provider.source = 'local';
  await send(app, {
    workspaceId: workspace.id,
    messages: [{ role: 'user', text: 'again' }],
  });
  t.is(await models.copilotSession.countUserMessages(user.id), 1);
});

test('tool calls are left to the plugin, also those that are not JSON', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const call = (extra: object) => ({
    type: 'tool_call',
    call_id: 'c1',
    name: 'find',
    arguments: { word: 'plan' },
    ...extra,
  });
  const run = async (events: ProviderEvent[]) => {
    provider.events = events;
    return (
      await send(app, {
        workspaceId: workspace.id,
        messages: [{ role: 'user', text: 'find' }],
        tools: [find],
      })
    ).events;
  };
  for (const reason of ['tool_calls', 'tool_use', 'stop']) {
    t.deepEqual(
      await run([
        { type: 'reasoning_delta', text: 'private thought' },
        call({ thought: 'private thought' }),
        call({ call_id: 'c2', arguments: {}, arguments_error: 'EOF' }),
        { type: 'done', finish_reason: reason },
      ]),
      [
        { event: 'message', data: { type: 'activity' } },
        {
          event: 'message',
          data: {
            type: 'tool-call',
            id: 'c1',
            name: 'find',
            input: { word: 'plan' },
          },
        },
        {
          event: 'message',
          data: { type: 'tool-call', id: 'c2', name: 'find' },
        },
        { event: 'complete', data: { version: 1, finishReason: 'tool-calls' } },
      ]
    );
  }
  for (const [reason, finishReason] of [
    ['length', 'length'],
    [undefined, 'interrupted'],
    ['content_filter', 'filtered'],
  ]) {
    const events = await run([
      call({}),
      { type: 'done', finish_reason: reason },
    ]);
    t.deepEqual(events.at(-1)?.data, { version: 1, finishReason });
  }
  // Providers refuse a history with tools that the request does not define.
  await send(app, {
    workspaceId: workspace.id,
    messages: [
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'c1', name: 'gone', input: {} }],
      },
      { role: 'tool', toolCallId: 'c1', text: 'done' },
    ],
  });
  t.is(provider.calls.at(-1)?.request.tools[0].name, 'gone');
});

test('an answer with a schema arrives as one value', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const run = async (responseSchema: object, answer: string, extra = {}) => {
    const half = answer.length / 2;
    provider.events = say(answer.slice(0, half), answer.slice(half));
    const { events } = await send(app, {
      workspaceId: workspace.id,
      messages: [{ role: 'user', text: 'extract' }],
      responseSchema,
      ...extra,
    });
    t.is(events.at(-1)?.data.finishReason, 'stop');
    t.false(events.some(({ data }) => data.type === 'text-delta'));
    return events.find(({ data }) => data.type === 'object')?.data;
  };
  const card = {
    type: 'object',
    properties: {
      title: { type: 'string', maxLength: 10 },
      note: { type: 'string', maxLength: 10 },
      mark: { oneOf: [{ type: 'null' }, { type: 'integer', minimum: 1 }] },
    },
    required: ['title'],
    additionalProperties: false,
  };
  t.deepEqual(await run(card, '{"title":"A","note":null,"mark":null}'), {
    type: 'object',
    value: { title: 'A', mark: null },
  });
  const sent = provider.calls.at(-1)?.request;
  // Strict providers want every property and none of the limits.
  t.deepEqual(sent.response_schema, {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'maxLength: 10' },
      note: {
        anyOf: [
          { type: 'string', description: 'maxLength: 10' },
          { type: 'null' },
        ],
      },
      mark: {
        anyOf: [
          { type: 'null' },
          { type: 'integer', description: 'minimum: 1' },
        ],
      },
    },
    required: ['title', 'note', 'mark'],
    additionalProperties: false,
  });
  t.regex(sent.messages[0].content[0].text, /JSON Schema.*"anyOf"/s);

  const list = { type: 'array', maxItems: 5, items: card };
  t.deepEqual(
    await run(list, '```json\n{"value":[{"title":"A","note":null}]}\n```'),
    { type: 'object', value: [{ title: 'A' }] }
  );
  t.is(provider.calls.at(-1)?.request.response_schema.type, 'object');
  // A provider without a JSON mode can ignore the wrapper.
  t.deepEqual(await run(list, '[]'), { type: 'object', value: [] });
  t.deepEqual(await run(card, 'Sorry, no.'), { type: 'object' });
  // Some providers cannot do both, so the instruction has to be enough.
  await run(card, '{"title":"A"}', { tools: [find] });
  t.is(provider.calls.at(-1)?.request.response_schema, undefined);

  provider.calls = [];
  const { status } = await send(app, {
    workspaceId: workspace.id,
    messages: [{ role: 'user', text: 'extract' }],
    responseSchema: { $ref: '#' },
  });
  t.is(status, 400);
  t.is(provider.calls.length, 0);
});

test('a busy provider is told apart from a used-up quota', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const body = {
    workspaceId: workspace.id,
    messages: [{ role: 'user', text: 'question' }],
  };
  provider.events = [
    {
      type: 'error',
      message: 'upstream returned status 429: private provider text',
    },
  ];
  t.deepEqual((await send(app, body)).events, [
    { event: 'error', data: { status: 429 } },
  ]);
  provider.events = [
    { type: 'error', message: 'failed after status 429 was mentioned' },
  ];
  t.deepEqual((await send(app, body)).events, [
    { event: 'error', data: { status: 500 } },
  ]);
  provider.calls = [];
  provider.refuse = 'access_unavailable';
  t.is((await send(app, body)).status, 402);
  t.is(provider.calls.length, 0);
});

test('a request without a usable model is told apart from a failed one', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const body = {
    workspaceId: workspace.id,
    messages: [{ role: 'user', text: 'question' }],
  };
  for (const [refusal, status] of [
    ['[affine-runtime:invalid_state] no_compatible_target', 501],
    ['[affine-runtime:invalid_state] byok_disabled', 501],
    ['[affine-runtime:invalid_input] target_unavailable', 501],
    ['managed_target_unavailable', 501],
    ['database is not reachable', 500],
  ] as const) {
    provider.refuse = refusal;
    t.is((await send(app, body)).status, status, refusal);
  }
  t.is(provider.calls.length, 0);
  // Only the content of a request can also rule out every model.
  provider.refuse = undefined;
  provider.events = [{ type: 'error', message: 'no_compatible_target' }];
  t.is((await send(app, body)).status, 501);
});

test('files of 10 MB reach the model, and other text than base64 does not', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const ask = (...files: string[]) =>
    send(app, {
      workspaceId: workspace.id,
      messages: [
        {
          role: 'user',
          text: '',
          files: files.map(data => ({ mimeType: 'image/jpeg', data })),
        },
      ],
    });
  const megabytes = (size: number) =>
    Buffer.alloc(size * 1024 * 1024, 'synthetic').toString('base64');
  for (const size of [3, 10]) {
    const data = megabytes(size);
    t.is((await ask(data)).status, 200, `${size} MB`);
    const { content } =
      provider.calls[provider.calls.length - 1].request.messages.at(-1);
    t.true(content.at(-1).source.data === data);
  }
  provider.calls = [];
  t.is((await ask(megabytes(6), megabytes(5))).status, 400);
  for (const data of ['aGk', 'aG=k', 'a===', '====', 'aG k', 'aG-_', '']) {
    t.is((await ask(data)).status, 400, data);
  }
  t.is(provider.calls.length, 0);
  for (const data of ['aGkh', 'aGk=', 'aA==']) {
    t.is((await ask(data)).status, 200, data);
  }
});

test('long material in several messages of the user reaches the model whole', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  // How clients send text that would be too long as one JSON message.
  const line = 'She said "yes" and went on to the next one of the houses.\n';
  const note = line.repeat(Math.floor(262_100 / 2 / line.length));
  const texts = ['Shorten this', `First\n${note}`, `Second\n${note}`];
  const { status } = await send(app, {
    workspaceId: workspace.id,
    messages: texts.map(text => ({ role: 'user', text })),
  });
  t.is(status, 200);
  const [, ...messages] = provider.calls[0].request.messages;
  t.deepEqual(
    messages,
    texts.map(text => ({ role: 'user', content: [{ type: 'text', text }] }))
  );
});

test('only members of a workspace can send, and only valid requests', async t => {
  const { app, db } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const messages = [{ role: 'user', text: 'question' }];
  for (const body of [
    {},
    { messages },
    { workspaceId: workspace.id, messages: [] },
    { workspaceId: workspace.id, messages, model: 'other' },
    { workspaceId: workspace.id, messages: [{ role: 'system', text: 'x' }] },
    {
      workspaceId: workspace.id,
      messages: [
        {
          role: 'user',
          text: '',
          files: [{ mimeType: 'text/html', data: 'aGk=' }],
        },
      ],
    },
  ]) {
    t.is((await send(app, body)).status, 400, JSON.stringify(body));
  }
  await app.logout();
  await app.signupV1();
  t.is((await send(app, { workspaceId: workspace.id, messages })).status, 403);
  t.is(
    (
      await app
        .POST('/api/copilot/plugins/search')
        .send({ workspaceId: workspace.id, query: 'plan', limit: 3 })
    ).status,
    403
  );
  await app.logout();
  t.is((await send(app, { workspaceId: workspace.id, messages })).status, 401);
  t.is(provider.calls.length, 0);
  t.is(await db.aiSession.count(), 0);
});

test('a lost connection stops the model and leaves no text', async t => {
  const { app, db } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  provider.events = say('draft').slice(0, 1);
  provider.hang = true;
  const { Cookie } = (
    app.POST(path) as unknown as { header: { Cookie: string[] } }
  ).header;
  const request = httpRequest(app.url() + path, {
    method: 'POST',
    headers: { cookie: Cookie.join('; '), 'content-type': 'application/json' },
  });
  request.end(
    JSON.stringify({
      workspaceId: workspace.id,
      messages: [{ role: 'user', text: 'question' }],
    })
  );
  const [response] = (await once(request, 'response')) as [IncomingMessage];
  response.on('error', () => {});
  let received = '';
  for await (const chunk of response.iterator({ destroyOnReturn: false })) {
    received += String(chunk);
    if (/^event: ping$[^]*\n\n$/m.test(received)) break;
  }
  t.regex(received, /draft/);
  // Clients take this for a sign of life while the model is silent.
  t.regex(received, /event: ping\nid: \d+\ndata: \n\n$/);
  t.is(provider.aborted, 0);
  request.destroy();
  for (let attempt = 0; attempt < 100 && !provider.aborted; attempt++) {
    await delay(50);
  }
  t.is(provider.aborted, 1);
  let deleted: unknown;
  for (let attempt = 0; attempt < 100 && !deleted; attempt++) {
    deleted = (await db.aiSession.findFirst())?.deletedAt;
    await delay(50);
  }
  t.truthy(deleted);
  t.is(await db.aiSessionMessage.count(), 0);
});
