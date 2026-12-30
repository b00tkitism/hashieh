import { describe, expect, test, vi } from 'vitest';

import { createWorkspaceByokLocalLease } from './byok-local-lease';
import type { CopilotClient } from './copilot-client';
import { AIRequestService } from './service';

vi.mock('./byok-local-lease', () => ({
  createWorkspaceByokLocalLease: vi.fn(async () => 'lease'),
}));
vi.mock('./copilot-client', () => ({
  CopilotClient: vi.fn(),
  Endpoint: {
    PluginText: 'plugin-stream',
    StreamObject: 'stream-object',
    Action: 'action',
  },
}));

function client() {
  const source = Object.assign(new EventTarget(), {
    readyState: 1,
    close: vi.fn(),
  });
  const value = {
    createSession: vi.fn(async () => 'isolated'),
    createMessage: vi.fn(async () => 'message'),
    cleanupSessions: vi.fn(async () => []),
    chatTextStream: vi.fn(() => {
      queueMicrotask(() => {
        source.dispatchEvent(
          new MessageEvent('message', {
            data: JSON.stringify({ type: 'text-delta', textDelta: 'draft' }),
          })
        );
        source.dispatchEvent(
          new MessageEvent('complete', { data: JSON.stringify({ version: 1 }) })
        );
      });
      return source;
    }),
  };
  return { value, source, typed: value as unknown as CopilotClient };
}

describe('isolated plugin generation', () => {
  test('uses fresh sessions, explicit content and normal routing without action/editor/selected-source state', async () => {
    const fixture = client();
    const sync = vi.fn();
    const service = new AIRequestService(fixture.typed, sync);
    const actions = vi.fn();
    const subscription = service.actionEvents$.subscribe(actions);
    const signal = new AbortController().signal;
    const result = [];
    for await (const text of service.generatePluginText({
      workspaceId: 'workspace',
      content: 'explicit input',
      signal,
      maxOutputChars: 100,
      routeTargetId: 'chosen',
    })) {
      result.push(text);
    }
    expect(result).toEqual(['draft']);
    expect(fixture.value.createSession).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace',
        promptName: 'Chat With AFFiNE AI',
        pinned: false,
        reuseLatestChat: false,
      },
      { signal }
    );
    expect(fixture.value.createMessage).toHaveBeenCalledWith(
      { sessionId: 'isolated', content: 'explicit input' },
      { signal }
    );
    expect(fixture.value.chatTextStream).toHaveBeenCalledWith(
      {
        sessionId: 'isolated',
        messageId: 'message',
        byokLeaseId: 'lease',
        routeTargetId: 'chosen',
        reasoning: false,
      },
      'plugin-stream'
    );
    expect(createWorkspaceByokLocalLease).toHaveBeenCalledWith(
      fixture.typed,
      'workspace',
      signal
    );
    expect(
      await service.createSession({
        workspaceId: 'workspace',
        promptName: 'Chat With AFFiNE AI',
        retry: true,
      })
    ).toBe('');
    expect(actions).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    expect(service.getActiveEditorContext()).toBeUndefined();
    expect(fixture.value.cleanupSessions).toHaveBeenCalledWith(
      { workspaceId: 'workspace', docId: undefined, sessionIds: ['isolated'] },
      { timeout: 2000 }
    );
    subscription.unsubscribe();
  });

  test('marks the session for a server that can delete it, even if this client disappears', async () => {
    for (const ephemeral of [true, false, undefined]) {
      const fixture = client();
      const service = new AIRequestService(fixture.typed);
      for await (const _ of service.generatePluginText({
        workspaceId: 'workspace',
        content: 'explicit input',
        signal: new AbortController().signal,
        maxOutputChars: 100,
        ephemeral,
      }));
      const [options] = fixture.value.createSession.mock
        .calls[0] as unknown as [object];
      // An older server rejects the whole request for an unknown option.
      expect('ephemeral' in options).toBe(ephemeral === true);
    }
  });

  test('abort before session completion sends no message and removes only the isolated session', async () => {
    const fixture = client();
    const controller = new AbortController();
    fixture.value.createSession.mockImplementation(async () => {
      controller.abort();
      return 'isolated';
    });
    const service = new AIRequestService(fixture.typed);
    await expect(
      service
        .generatePluginText({
          workspaceId: 'workspace',
          content: 'secret',
          signal: controller.signal,
          maxOutputChars: 100,
        })
        .next()
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(fixture.value.createMessage).not.toHaveBeenCalled();
    expect(fixture.value.chatTextStream).not.toHaveBeenCalled();
    expect(fixture.value.cleanupSessions).toHaveBeenCalledTimes(1);
  });
});
