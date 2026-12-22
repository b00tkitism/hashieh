import '../../plugins/copilot';

import { randomUUID } from 'node:crypto';

import { withdrawCopilotMessageMutation } from '@affine/graphql';
import type { TestFn } from 'ava';
import ava from 'ava';

import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { installMockCopilotRuntime } from '../mocks';
import { createTestingApp, createWorkspace, type TestingApp } from '../utils';
import {
  chatWithText,
  createCopilotMessage,
  createCopilotSession,
  getHistories,
} from '../utils/copilot';

const test = ava.serial as TestFn<{
  app: TestingApp;
  restoreRuntime: () => void;
}>;

test.before(async t => {
  const restoreRuntime = installMockCopilotRuntime();
  t.context = { app: await createTestingApp(), restoreRuntime };
});

test.beforeEach(async t => {
  await t.context.app.initTestingDB();
  await t.context.app
    .get(BackendRuntimeProvider)
    .activateWorkspaceLifecycleV1();
});

test.after.always(async t => {
  t.context.restoreRuntime?.();
  await t.context.app?.close();
});

async function withdraw(app: TestingApp, sessionId: string, messageId: string) {
  const result = await app.gql({
    query: withdrawCopilotMessageMutation,
    variables: { sessionId, messageId },
  });
  return result.withdrawCopilotMessage;
}

test('a client can decide an unknown delivery and send the question once', async t => {
  const { app } = t.context;
  await app.signupV1();
  const workspace = await createWorkspace(app);
  const docId = randomUUID();
  const sessionId = await createCopilotSession(
    app,
    workspace.id,
    docId,
    'Chat With AFFiNE AI'
  );
  const questions = async () => {
    const [history] = await getHistories(app, {
      workspaceId: workspace.id,
      docId,
    });
    return history.messages
      .filter(message => message.role === 'user')
      .map(message => message.content);
  };

  const answered = await createCopilotMessage(app, sessionId, 'first');
  await chatWithText(app, sessionId, answered);
  t.false(await withdraw(app, sessionId, answered));

  // The question was lost, so it is withdrawn and sent again.
  const lost = await createCopilotMessage(app, sessionId, 'second');
  t.true(await withdraw(app, sessionId, lost));
  const again = await createCopilotMessage(app, sessionId, 'second');
  await chatWithText(app, sessionId, again);
  // The first request for an answer finally arrives.
  await t.throwsAsync(chatWithText(app, sessionId, lost));
  t.deepEqual(await questions(), ['first', 'second']);

  const waiting = await createCopilotMessage(app, sessionId, 'third');
  await app.signupV1();
  await t.throwsAsync(withdraw(app, sessionId, waiting));
});

test('a server without the mutation answers with an error the client recognizes', async t => {
  const { app } = t.context;
  await app.signupV1();
  const response = await app.POST('/graphql').send({
    query: withdrawCopilotMessageMutation.query.replaceAll(
      'withdrawCopilotMessage(sessionId',
      'withdrawCopilotMessageOnNewerServer(sessionId'
    ),
    variables: { sessionId: randomUUID(), messageId: randomUUID() },
  });
  t.is(response.status, 400);
  const [error] = response.body.errors;
  t.is(error.extensions.name, 'GRAPHQL_BAD_REQUEST');
  t.regex(
    error.extensions.message,
    /Cannot query field "withdrawCopilotMessageOnNewerServer" on type "Mutation"/
  );
});
