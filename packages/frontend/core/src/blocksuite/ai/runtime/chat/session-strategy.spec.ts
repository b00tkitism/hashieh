import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { describe, expect, test, vi } from 'vitest';

import type { AIRequestService } from '../request';
import {
  type AIChatSessionStrategy,
  ChatBlockAIChatSessionStrategy,
  DocAIChatSessionStrategy,
  ForkAIChatSessionStrategy,
  PlaygroundAIChatSessionStrategy,
  WorkspaceAIChatSessionStrategy,
} from './session-strategy';
import type { AIChatScope } from './state';

const history = {
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
  title: 'Synthetic session',
  messages: [],
} as unknown as CopilotChatHistoryFragment;
const docScope: AIChatScope = {
  kind: 'doc',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
};
const cases: {
  name: string;
  scope: AIChatScope;
  strategy: AIChatSessionStrategy;
  lists: CopilotChatHistoryFragment[][];
}[] = [
  {
    name: 'pinned document',
    scope: docScope,
    strategy: new DocAIChatSessionStrategy(),
    lists: [[history]],
  },
  {
    name: 'recent document',
    scope: docScope,
    strategy: new DocAIChatSessionStrategy(),
    lists: [[], [history]],
  },
  {
    name: 'pending document',
    scope: { ...docScope, pendingSessionId: 'session-1' },
    strategy: new DocAIChatSessionStrategy(),
    lists: [[]],
  },
  {
    name: 'workspace',
    scope: { kind: 'workspace', workspaceId: 'workspace-1' },
    strategy: new WorkspaceAIChatSessionStrategy(),
    lists: [[history]],
  },
  {
    name: 'fork',
    scope: {
      kind: 'fork',
      workspaceId: 'workspace-1',
      parentSessionId: 'session-1',
    },
    strategy: new ForkAIChatSessionStrategy(),
    lists: [],
  },
  {
    name: 'chat block',
    scope: {
      kind: 'chat-block',
      workspaceId: 'workspace-1',
      docId: 'doc-1',
      blockId: 'block-1',
      parentSessionId: 'session-1',
    },
    strategy: new ChatBlockAIChatSessionStrategy(),
    lists: [],
  },
  {
    name: 'playground',
    scope: {
      kind: 'playground',
      workspaceId: 'workspace-1',
      parentSessionId: 'session-1',
    },
    strategy: new PlaygroundAIChatSessionStrategy(),
    lists: [],
  },
];

function createRequest(lists: CopilotChatHistoryFragment[][]) {
  let listIndex = 0;
  return {
    getSessions: vi
      .fn()
      .mockImplementation(async () => lists[listIndex++] ?? []),
    getSession: vi.fn().mockResolvedValue(history),
  } as unknown as AIRequestService;
}

describe.each(cases)('$name session creation', ({ strategy, scope }) => {
  test('passes the caller signal through creation and any fork history read', async () => {
    const request = {
      createSessionWithHistory: vi.fn().mockResolvedValue(history),
      forkChat: vi.fn().mockResolvedValue('session-1'),
      getSession: vi.fn().mockResolvedValue(history),
    } as unknown as AIRequestService;
    const controller = new AbortController();
    expect(
      await strategy.createSession(scope, request, {}, controller.signal)
    ).toBe(history);
    if ('parentSessionId' in scope && scope.parentSessionId) {
      expect(vi.mocked(request.forkChat).mock.calls[0][1]).toBe(
        controller.signal
      );
      expect(vi.mocked(request.getSession).mock.calls[0][2]).toBe(
        controller.signal
      );
    } else {
      expect(vi.mocked(request.createSessionWithHistory).mock.calls[0][1]).toBe(
        controller.signal
      );
    }
  });

  test('does not create or fork after prior cancellation', async () => {
    const request = {
      createSessionWithHistory: vi.fn(),
      forkChat: vi.fn(),
      getSession: vi.fn(),
    } as unknown as AIRequestService;
    expect(
      await strategy.createSession(scope, request, {}, AbortSignal.abort())
    ).toBeNull();
    expect(request.createSessionWithHistory).not.toHaveBeenCalled();
    expect(request.forkChat).not.toHaveBeenCalled();
    expect(request.getSession).not.toHaveBeenCalled();
  });
});

test.each(['creation', 'history'] as const)(
  'a canceled fork %s cannot publish history or start another read',
  async stage => {
    const pending = Promise.withResolvers<void>();
    const request = {
      forkChat: vi.fn().mockImplementation(async () => {
        if (stage === 'creation') await pending.promise;
        return 'new-session';
      }),
      getSession: vi.fn().mockImplementation(async () => {
        await pending.promise;
        return history;
      }),
    } as unknown as AIRequestService;
    const controller = new AbortController();
    const completion = new ForkAIChatSessionStrategy().createSession(
      {
        kind: 'fork',
        workspaceId: 'workspace-1',
        parentSessionId: 'parent-session',
      },
      request,
      {},
      controller.signal
    );
    if (stage === 'history')
      await vi.waitFor(() => expect(request.getSession).toHaveBeenCalledOnce());
    controller.abort();
    pending.resolve();
    expect(await completion).toBeNull();
    expect(request.getSession).toHaveBeenCalledTimes(
      stage === 'history' ? 1 : 0
    );
  }
);

describe.each(cases)('$name initial session', ({ strategy, scope, lists }) => {
  test('propagates the same abort signal through lists and full history', async () => {
    const request = createRequest(lists);
    const controller = new AbortController();
    expect(
      await strategy.loadInitialSession(scope, request, controller.signal)
    ).toBe(history);
    expect(request.getSessions).toHaveBeenCalledTimes(lists.length);
    for (const call of vi.mocked(request.getSessions).mock.calls) {
      expect(call[3]).toBe(controller.signal);
    }
    expect(request.getSession).toHaveBeenCalledExactlyOnceWith(
      'workspace-1',
      'session-1',
      controller.signal
    );
  });

  test('does not contact the server after prior cancellation', async () => {
    const request = createRequest(lists);
    expect(
      await strategy.loadInitialSession(scope, request, AbortSignal.abort())
    ).toBeNull();
    expect(request.getSessions).not.toHaveBeenCalled();
    expect(request.getSession).not.toHaveBeenCalled();
  });

  test('does not publish history or a listed fallback after cancellation', async () => {
    const request = createRequest(lists);
    const controller = new AbortController();
    vi.mocked(request.getSession).mockImplementation(async () => {
      controller.abort();
      return history;
    });
    expect(
      await strategy.loadInitialSession(scope, request, controller.signal)
    ).toBeNull();
    expect(request.getSession).toHaveBeenCalledOnce();
  });

  if (lists.length) {
    test.each(lists.map((_, index) => index))(
      'cancellation at list %i prevents all subsequent requests',
      async listIndex => {
        const request = createRequest(lists);
        const controller = new AbortController();
        let calls = 0;
        vi.mocked(request.getSessions).mockImplementation(async () => {
          const index = calls++;
          if (index === listIndex) controller.abort();
          return lists[index];
        });
        expect(
          await strategy.loadInitialSession(scope, request, controller.signal)
        ).toBeNull();
        expect(request.getSessions).toHaveBeenCalledTimes(listIndex + 1);
        expect(request.getSession).not.toHaveBeenCalled();
      }
    );
  }
});
