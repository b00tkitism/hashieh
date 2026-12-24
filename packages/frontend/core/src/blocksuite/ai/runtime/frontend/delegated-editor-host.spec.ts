import type { DelegatedToolRequest } from '@affine/realtime';
import type { PluginAIBridge } from '@affine-ext/host/ai';
import { Subject } from 'rxjs';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { DelegatedEditorHost } from './delegated-editor-host';
import { readNodes } from './live-projection';

vi.mock('@blocksuite/affine/std/gfx', () => ({
  GfxControllerIdentifier: Symbol('gfx'),
}));
vi.mock('@blocksuite/affine/std', () => ({
  TextSelection: class {
    static type = 'text';
  },
  SurfaceSelection: class {
    static type = 'surface';
  },
}));
vi.mock('./live-projection', () => ({
  getLiveEditorMode: () => 'page',
  getLiveSelectionIds: () => [],
  lightEditorContext: (_host: unknown, state: string) => ({
    editor_state_id: state,
  }),
  readEditorState: (_host: unknown, state: string) => ({
    editor_state_id: state,
  }),
  readNodes: vi.fn(),
  readSelection: vi.fn(),
  snapshotDocument: vi.fn(),
}));

const hosts = new Set<DelegatedEditorHost>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      visibilityState: 'visible',
      hasFocus: vi.fn(() => true),
    })
  );
});

afterEach(async () => {
  for (const host of hosts) host.dispose();
  hosts.clear();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function setup({
  enabled = true,
  available = true,
  supported = true,
  autostart = true,
  isAnswering = undefined as undefined | (() => boolean),
  /** Without a note, as on the page of the chat itself. */
  hasNote = true,
  workspaceTools = false,
  delay = 0,
} = {}) {
  /** Of the server, which a test can change while it runs. */
  const state = { supported, delay };
  const events = new Subject<unknown>();
  const changes = new Subject<void>();
  const blockUpdated = new Subject<void>();
  const selectionChanged = new Subject<void>();
  let selectionStart = 0;
  let surfaceEditing = false;
  const requests: Array<{ op: string; input: Record<string, unknown> }> = [];
  const descriptor = {
    id: 'test.plugin:search',
    revision: crypto.randomUUID(),
    kind: 'read',
  };
  const plugins = {
    accountId: vi.fn(() => 'account'),
    list: vi.fn<PluginAIBridge['list']>(() => (available ? [descriptor] : [])),
    invoke: vi.fn<PluginAIBridge['invoke']>(async () => ({ text: 'answer' })),
    proposal: vi.fn((id: string) => ({ id, status: 'unknown' as const })),
    outcomes: vi.fn<PluginAIBridge['outcomes']>(() => []),
    review: vi.fn(),
    cancel: vi.fn(),
    endSession: vi.fn(),
    renderMarkdown: vi.fn(() => ({ dispose() {} })),
    openDoc: vi.fn(),
    subscribe: vi.fn((listener: () => void) => {
      const subscription = changes.subscribe(listener);
      return () => subscription.unsubscribe();
    }),
  };
  const realtime = {
    subscribe: vi.fn(() => events),
    request: vi.fn(
      async (
        op: string,
        input: Record<string, unknown>,
        options?: { timeoutMs?: number }
      ) => {
        requests.push({ op, input });
        if (op === 'copilot.delegated.capabilities') {
          // As the real client: 10 seconds, unless the caller wants less.
          const limit = options?.timeoutMs ?? 10_000;
          if (state.delay) {
            await new Promise(resolve =>
              setTimeout(resolve, Math.min(state.delay, limit))
            );
          }
          if (state.delay >= limit) throw new Error('timed out');
          if (!state.supported) throw new Error('Unsupported request');
          return {
            pluginTools: 1,
            ...(workspaceTools && { workspaceTools: 1 }),
          };
        }
        return { ok: true };
      }
    ),
  };
  const host = new DelegatedEditorHost({
    realtime: realtime as never,
    host: (!hasNote
      ? undefined
      : {
          store: { readonly$: { value: false }, slots: { blockUpdated } },
          selection: {
            find: (kind: { type: string }) =>
              kind.type === 'surface'
                ? {
                    blockId: 'surface',
                    elements: [],
                    editing: surfaceEditing,
                    inoperable: false,
                  }
                : {
                    from: {
                      blockId: 'block',
                      index: selectionStart,
                      length: 2,
                    },
                    to: null,
                    reverse: false,
                  },
            slots: { changed: selectionChanged },
          },
          std: {
            get: () => ({
              viewport: {
                viewportUpdated: new Subject<void>(),
                sizeUpdated: new Subject<void>(),
              },
            }),
          },
        }) as never,
    workspaceId: 'workspace',
    docId: hasNote ? 'doc' : undefined,
    sessionId: 'session',
    plugins: enabled ? plugins : undefined,
    isAnswering,
  });
  hosts.add(host);
  if (autostart) await host.start();
  const upsert = () =>
    requests.findLast(item => item.op.endsWith('.upsert'))!.input;
  const responses = () =>
    requests
      .filter(item => item.op.endsWith('.respond'))
      .map(item => item.input);
  const request = (
    tool: DelegatedToolRequest['tool'] = 'frontend_invoke_plugin_tool'
  ): DelegatedToolRequest => ({
    type: 'request',
    requestId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    toolCallId: 'call',
    sessionId: 'session',
    workspaceId: 'workspace',
    ...(hasNote && { docId: 'doc' }),
    clientId: host.clientId,
    editorStateId: String(upsert().editorStateId),
    deadlineAt: Date.now() + 15_000,
    tool,
    args:
      tool === 'frontend_invoke_plugin_tool'
        ? {
            tool_id: descriptor.id,
            revision: descriptor.revision,
            arguments: { query: 'hello' },
          }
        : {},
  });
  return {
    server: state,
    editSurface: () => {
      surfaceEditing = true;
      selectionChanged.next();
    },
    select: (start: number) => {
      selectionStart = start;
      selectionChanged.next();
    },
    host,
    plugins,
    changes,
    events,
    blockUpdated,
    requests,
    upsert,
    responses,
    request,
    descriptor,
    realtime,
  };
}

type State = Awaited<ReturnType<typeof setup>>;
type AIToolScope = Parameters<
  Parameters<PluginAIBridge['invoke']>[0]['current']
>[0];

const aiError = (code: string, message = '') =>
  Object.assign(new Error(message), { name: 'AIError', code });

describe('delegated plugin tool integration', () => {
  test('a rejected response aborts the proposal scope after tool execution', async () => {
    const state = await setup();
    state.realtime.request.mockResolvedValue({ accepted: false } as never);
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.plugins.invoke).toHaveBeenCalledOnce();
    expect(state.plugins.invoke.mock.calls[0][0].signal.aborted).toBe(true);
  });

  test('response delivery failure aborts the proposal scope and reports no raw error', async () => {
    const state = await setup();
    state.realtime.request.mockRejectedValueOnce(
      new Error('private response body')
    );
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    expect(state.plugins.invoke.mock.calls[0][0].signal.aborted).toBe(true);
    expect(state.responses()[0].error).toMatchObject({
      code: 'PLUGIN_TOOL_FAILED',
      retryable: false,
    });
    expect(JSON.stringify(state.responses())).not.toContain(
      'private response body'
    );
  });
  test('Stop cancels matching pending proposals without disposing the editor lease', async () => {
    const state = await setup();
    state.host.cancelWork();
    expect(state.plugins.cancel).toHaveBeenCalledWith(
      state.host.clientId,
      'session'
    );
    expect(state.events.observed).toBe(true);
    expect(state.requests.some(item => item.op.endsWith('.release'))).toBe(
      false
    );
  });
  test('the next question keeps the proposals of a finished answer, and Stop does not', async () => {
    let answering = false;
    const finished = await setup({ isAnswering: () => answering });
    finished.host.dispose();
    expect(finished.plugins.cancel).not.toHaveBeenCalled();
    answering = true;
    const stopped = await setup({ isAnswering: () => answering });
    stopped.host.dispose();
    expect(stopped.plugins.cancel).toHaveBeenCalledWith(
      stopped.host.clientId,
      'session'
    );
  });
  test('the next question tells the model what became of proposals', async () => {
    const state = await setup();
    expect(JSON.parse(state.host.context())).not.toHaveProperty(
      'plugin_proposals'
    );
    const outcomes = [{ id: 'proposal', status: 'applied' as const }];
    state.plugins.outcomes.mockReturnValue(outcomes);
    expect(JSON.parse(state.host.context()).plugin_proposals).toEqual(outcomes);
    expect(state.plugins.outcomes).toHaveBeenLastCalledWith('session');
  });
  test.each([{ enabled: false }, { available: false }])(
    'does not negotiate without approved tools: %j',
    async options => {
      const state = await setup(options);
      expect(
        state.requests.some(item => item.op.endsWith('.capabilities'))
      ).toBe(false);
      expect(state.upsert().capabilities).toHaveLength(4);
      state.events.next(state.request());
      await vi.advanceTimersByTimeAsync(0);
      expect(state.plugins.invoke).not.toHaveBeenCalled();
      expect(state.responses()[0].error).toMatchObject({
        code: 'PLUGIN_TOOL_UNAVAILABLE',
      });
    }
  );

  test('a chat without a note offers plugin tools alone, also without the focus', async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    const state = await setup({ hasNote: false, workspaceTools: true });
    expect(state.upsert()).toEqual({
      clientId: state.host.clientId,
      sessionId: 'session',
      workspaceId: 'workspace',
      editorStateId: expect.any(String),
      readonly: true,
      focused: false,
      visible: true,
      capabilities: [
        'frontend_list_plugin_tools',
        'frontend_invoke_plugin_tool',
      ],
    });
    expect(state.plugins.list.mock.lastCall?.[0].docId).toBeUndefined();
    expect(JSON.parse(state.host.context())).toEqual({
      workspace_id: 'workspace',
      session_id: 'session',
      editor_state_id: state.upsert().editorStateId,
    });
    state.events.next(state.request('frontend_list_plugin_tools'));
    state.plugins.invoke.mockImplementationOnce(async identity => {
      expect(identity.docId).toBeUndefined();
      expect(identity.current('session')).toBe(true);
      identity.show?.({ markdown: '**Three** cards' });
      return { count: 3 };
    });
    state.events.next(state.request());
    state.events.next(state.request('frontend_read_selection'));
    await vi.advanceTimersByTimeAsync(0);
    const [listed, read, invoked] = state.responses();
    expect(listed.result).toMatchObject({ tools: [state.descriptor] });
    expect(read.error).toMatchObject({ code: 'FRONTEND_READ_FAILED' });
    expect(invoked.result).toMatchObject({
      result: { count: 3 },
      display: { markdown: '**Three** cards' },
    });
  });

  test('a chat without a note asks nothing more of an older server', async () => {
    const state = await setup({ hasNote: false });
    expect(state.requests.map(({ op }) => op)).toEqual([
      'copilot.delegated.capabilities',
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.requests).toHaveLength(1);
  });

  test('only a server that knows it hears whether the chat is visible', async () => {
    expect((await setup()).upsert()).not.toHaveProperty('visible');
    const state = await setup({ workspaceTools: true });
    expect(state.upsert()).toMatchObject({ docId: 'doc', visible: true });
  });

  test('a slow line does not take the plugin tools away', async () => {
    const starting = setup({ delay: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await starting).upsert().capabilities).toHaveLength(6);
  });

  test('a check that fails later keeps what the server said before', async () => {
    const { server, requests, upsert } = await setup();
    server.supported = false;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(
      requests.filter(item => item.op.endsWith('.capabilities')).length
    ).toBeGreaterThan(1);
    expect(upsert().capabilities).toHaveLength(6);
  });

  test('older servers retain four existing reads and cache negotiation failure', async () => {
    const state = await setup({ supported: false });
    expect(state.upsert().capabilities).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(
      state.requests.filter(item => item.op.endsWith('.capabilities'))
    ).toHaveLength(1);
    state.events.next(state.request('frontend_get_editor_state'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].result).toEqual({
      editor_state_id: state.upsert().editorStateId,
    });
  });

  test('discovers and invokes only through the revision-bound bridge', async () => {
    const state = await setup();
    expect(state.upsert().capabilities).toHaveLength(6);
    state.events.next(state.request('frontend_list_plugin_tools'));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].result).toEqual({
      editor_state_id: state.upsert().editorStateId,
      tools: [state.descriptor],
    });
    const request = state.request();
    state.events.next(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.plugins.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        account: 'account',
        workspaceId: 'workspace',
        docId: 'doc',
        sessionId: 'session',
        clientId: state.host.clientId,
        editorStateId: request.editorStateId,
        requestId: request.requestId,
      }),
      state.descriptor.id,
      state.descriptor.revision,
      { query: 'hello' }
    );
    expect(state.plugins.invoke.mock.calls[0][0].current()).toBe(true);
    expect(state.responses()[1].result).toEqual({
      editor_state_id: request.editorStateId,
      tool_id: state.descriptor.id,
      revision: state.descriptor.revision,
      result: { text: 'answer' },
    });
  });

  // The server's JSON parser refuses a lone surrogate, which ends the answer.
  test('text cut in the middle of an emoji is well-formed in every answer', async () => {
    const state = await setup();
    const cut = 'ab😀'.slice(0, 3);
    const answer = async (tool?: DelegatedToolRequest['tool']) => {
      state.events.next(state.request(tool));
      await vi.advanceTimersByTimeAsync(0);
      return state.responses().at(-1)!;
    };

    state.plugins.invoke.mockResolvedValueOnce([cut, { [cut]: cut, n: 1 }]);
    expect((await answer()).result).toMatchObject({
      result: ['ab\ufffd', { 'ab\ufffd': 'ab\ufffd', n: 1 }],
    });

    state.plugins.invoke.mockResolvedValueOnce(['a😀', null, true]);
    expect((await answer()).result).toMatchObject({
      result: ['a😀', null, true],
    });

    state.plugins.invoke.mockRejectedValueOnce(
      aiError('invalid_request', `${'x'.repeat(499)}😀`)
    );
    expect((await answer()).error).toMatchObject({
      message: `${'x'.repeat(499)}\ufffd`,
    });

    state.plugins.list.mockReturnValue([
      { ...state.descriptor, description: cut },
    ]);
    expect((await answer('frontend_list_plugin_tools')).result).toMatchObject({
      tools: [{ description: 'ab\ufffd' }],
    });

    vi.mocked(readNodes).mockResolvedValueOnce({
      blocks: [{ text: { content: cut, truncated: true } }],
    } as never);
    expect((await answer('frontend_read_nodes')).result).toEqual({
      blocks: [{ text: { content: 'ab\ufffd', truncated: true } }],
    });
  });

  test('ignores duplicate in-flight delivery without replacing cancellation identity', async () => {
    const state = await setup();
    const pending = Promise.withResolvers<unknown>();
    state.plugins.invoke.mockReturnValue(pending.promise);
    const request = state.request();
    state.events.next(request);
    state.events.next(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.plugins.invoke).toHaveBeenCalledTimes(1);
    pending.resolve({ text: 'answer' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()).toHaveLength(1);
  });

  test('revocation removes advertisements and rejects stale discovery', async () => {
    const state = await setup();
    const request = state.request('frontend_list_plugin_tools');
    state.plugins.list.mockReturnValue([]);
    state.changes.next();
    await vi.advanceTimersByTimeAsync(150);
    expect(state.upsert().capabilities).toHaveLength(4);
    state.events.next(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].error).toMatchObject({
      code: 'EDITOR_STATE_CHANGED',
    });
    expect(state.plugins.invoke).not.toHaveBeenCalled();
  });

  test.each(['account', 'document', 'focus', 'range', 'surface'])(
    'discards late results after %s changes',
    async change => {
      const state = await setup();
      const pending = Promise.withResolvers<unknown>();
      state.plugins.invoke.mockReturnValue(pending.promise);
      state.events.next(state.request());
      await vi.advanceTimersByTimeAsync(0);
      if (change === 'account') {
        state.plugins.accountId.mockReturnValue('different');
        state.changes.next();
      } else if (change === 'document') {
        state.blockUpdated.next();
      } else if (change === 'range') {
        state.select(3);
      } else if (change === 'surface') {
        state.editSurface();
      } else {
        vi.mocked(document.hasFocus).mockReturnValue(false);
      }
      expect(state.plugins.invoke.mock.calls[0][0].current()).toBe(false);
      pending.resolve({ text: 'must not escape' });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.responses()[0].error).toMatchObject({
        code: 'EDITOR_STATE_CHANGED',
      });
      expect(JSON.stringify(state.responses())).not.toContain(
        'must not escape'
      );
    }
  );

  /** The plugin host says how much of the editor a tool depends on. */
  const binding = (scope?: AIToolScope) => async (state: State) => {
    const pending = Promise.withResolvers<unknown>();
    state.plugins.invoke.mockImplementation(async identity => {
      if (!identity.current(scope)) throw aiError('stale_context');
      const result = await pending.promise;
      if (!identity.current(scope)) throw aiError('stale_context');
      return result;
    });
    return pending;
  };
  const changes = {
    document: (state: State) => state.blockUpdated.next(),
    range: (state: State) => state.select(3),
    focus: () => {
      vi.mocked(document.hasFocus).mockReturnValue(false);
      window.dispatchEvent(new Event('blur'));
    },
  };

  test.each([
    ['session', 'document', true],
    ['session', 'range', true],
    ['session', 'focus', true],
    ['document', 'range', true],
    ['document', 'focus', true],
    ['document', 'document', false],
    ['selection', 'document', true],
    ['selection', 'range', false],
    ['editor', 'document', false],
    ['editor', 'range', false],
    ['editor', 'focus', false],
  ] as const)(
    'a tool bound to the %s, when the %s changes, answers: %s',
    async (scope, change, delivered) => {
      // Before the request arrives, and while the tool runs.
      for (const early of [true, false]) {
        const state = await setup();
        const pending = await binding(scope)(state);
        const request = state.request();
        if (early) changes[change](state);
        state.events.next(request);
        await vi.advanceTimersByTimeAsync(0);
        if (!early) changes[change](state);
        pending.resolve({ text: 'answer' });
        await vi.advanceTimersByTimeAsync(0);
        const [response] = state.responses();
        // The server compares the identity with the one of its request.
        expect(response.editorStateId).toBe(request.editorStateId);
        if (delivered) {
          expect(response.result).toMatchObject({
            editor_state_id: request.editorStateId,
            result: { text: 'answer' },
          });
        } else {
          expect(response.error).toMatchObject({
            code: 'EDITOR_STATE_CHANGED',
            retryable: true,
          });
        }
        vi.mocked(document.hasFocus).mockReturnValue(true);
      }
    }
  );

  test('another account discards the result of every tool', async () => {
    const state = await setup();
    const pending = await binding('session')(state);
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    state.plugins.accountId.mockReturnValue('different');
    pending.resolve({ text: 'must not escape' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].error).toMatchObject({
      code: 'EDITOR_STATE_CHANGED',
    });
  });

  test('an edit just before a request does not hide the tools', async () => {
    const state = await setup();
    const request = state.request('frontend_list_plugin_tools');
    state.blockUpdated.next();
    changes.focus();
    state.events.next(request);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].result).toEqual({
      editor_state_id: request.editorStateId,
      tools: [state.descriptor],
    });
  });

  test('a plugin that starts for a call does not end the call', async () => {
    const state = await setup();
    const pending = await binding('editor')(state);
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    // The same tool, now with everything that its plugin knows about it.
    state.plugins.list.mockReturnValue([
      { ...state.descriptor, outputSchema: { type: 'null' } },
    ]);
    state.changes.next();
    pending.resolve({ text: 'answer' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()[0].result).toMatchObject({
      result: { text: 'answer' },
    });
  });

  test.each([
    ['invalid_request', 'invalid_request', true],
    ['limit_exceeded', 'limit_exceeded', true],
    ['busy', 'busy', true],
    ['offline', 'offline', true],
    ['transport', 'transport', true],
    ['stale_context', 'EDITOR_STATE_CHANGED', true],
    ['permission_denied', 'permission_denied', false],
    ['tool_unavailable', 'tool_unavailable', false],
    ['duplicate_request', 'duplicate_request', false],
    ['timeout', 'timeout', false],
    ['tool_failed', 'tool_failed', false],
  ])(
    'chat learns that a tool failed with %s',
    async (code, sent, retryable) => {
      const state = await setup();
      state.plugins.invoke.mockRejectedValue(
        aiError(code, 'nodes[2].key: too long' + ' '.repeat(600))
      );
      state.events.next(state.request());
      await vi.advanceTimersByTimeAsync(0);
      const error = state.responses()[0].error as { message: string };
      expect(error).toMatchObject({ code: sent, retryable });
      expect(error.message).toContain('nodes[2].key: too long');
      expect(error.message.length).toBeLessThanOrEqual(500);
    }
  );

  test('an unknown code or a raw exception stays on this device', async () => {
    const state = await setup();
    for (const error of [
      aiError('secret_code', 'private text'),
      new TypeError('private text'),
    ]) {
      state.plugins.invoke.mockRejectedValueOnce(error);
      state.events.next(state.request());
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(state.responses()).toHaveLength(2);
    for (const { error } of state.responses()) {
      expect(error).toMatchObject({
        code: 'PLUGIN_TOOL_FAILED',
        retryable: false,
      });
    }
    expect(JSON.stringify(state.responses())).not.toMatch(/private|secret/);
  });

  test('only matching cancellation aborts pending invocation and suppresses late response', async () => {
    const state = await setup();
    const pending = Promise.withResolvers<unknown>();
    state.plugins.invoke.mockReturnValue(pending.promise);
    const request = state.request();
    state.events.next(request);
    await vi.advanceTimersByTimeAsync(0);
    const signal = state.plugins.invoke.mock.calls[0][0].signal;
    state.events.next({ ...request, type: 'cancel', runId: 'different' });
    expect(signal.aborted).toBe(false);
    state.events.next({ ...request, type: 'cancel' });
    expect(signal.aborted).toBe(true);
    pending.resolve({ text: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()).toEqual([]);
  });

  test('deadlines abort handlers and return a non-retryable bounded failure', async () => {
    const state = await setup();
    state.plugins.invoke.mockImplementation(
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => reject(new Error('private handler failure')),
            { once: true }
          );
        })
    );
    state.events.next({ ...state.request(), deadlineAt: Date.now() + 500 });
    await vi.advanceTimersByTimeAsync(500);
    expect(state.responses()[0].error).toMatchObject({
      code: 'FRONTEND_TIMEOUT',
      retryable: false,
    });
    expect(JSON.stringify(state.responses())).not.toContain(
      'private handler failure'
    );
  });

  test('disposal aborts pending handlers, unsubscribes and prevents late responses', async () => {
    const state = await setup();
    const pending = Promise.withResolvers<unknown>();
    state.plugins.invoke.mockReturnValue(pending.promise);
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    state.host.dispose();
    hosts.delete(state.host);
    expect(state.plugins.invoke.mock.calls[0][0].signal.aborted).toBe(true);
    expect(state.changes.observed).toBe(false);
    expect(state.events.observed).toBe(false);
    pending.resolve({ text: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.responses()).toEqual([]);
  });

  test('an initially failed subscription rejects activation without leaving editor listeners', async () => {
    const state = await setup({ autostart: false });
    state.events.error(new Error('Private authentication detail'));
    await expect(state.host.start()).rejects.toThrow(
      'The editor connection is unavailable'
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(state.events.observed).toBe(false);
    expect(state.changes.observed).toBe(false);
    expect(state.blockUpdated.observed).toBe(false);
    expect(state.requests.some(request => request.op.endsWith('.upsert'))).toBe(
      false
    );
  });

  test('subscription failure cancels tools and stops leases without an unhandled error', async () => {
    const state = await setup();
    const pending = Promise.withResolvers<unknown>();
    state.plugins.invoke.mockReturnValue(pending.promise);
    state.events.next(state.request());
    await vi.advanceTimersByTimeAsync(0);
    state.events.error(new Error('Private authentication detail'));
    expect(state.plugins.invoke.mock.calls[0][0].signal.aborted).toBe(true);
    expect(state.changes.observed).toBe(false);
    expect(state.blockUpdated.observed).toBe(false);
    const upserts = state.requests.filter(request =>
      request.op.endsWith('.upsert')
    ).length;
    pending.resolve({ text: 'late' });
    await vi.advanceTimersByTimeAsync(30000);
    expect(
      state.requests.filter(request => request.op.endsWith('.upsert'))
    ).toHaveLength(upserts);
    expect(state.responses()).toEqual([]);
    await expect(state.host.sync()).rejects.toThrow(
      'The editor connection is unavailable'
    );
  });
});
