/**
 * @vitest-environment happy-dom
 */
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { SelectedSourcesProcessingError } from '../../provider/error';
import type { AIRequestService } from '../request';
import { AIChatRuntime } from './runtime';
import {
  DocAIChatSessionStrategy,
  ForkAIChatSessionStrategy,
  PlaygroundAIChatSessionStrategy,
} from './session-strategy';
import type { AIChatScope } from './state';

const docScope: AIChatScope = {
  kind: 'doc',
  workspaceId: 'workspace-1',
  docId: 'doc-1',
};

function session(
  overrides: Partial<CopilotChatHistoryFragment> = {}
): CopilotChatHistoryFragment {
  return {
    sessionId: 'session-1',
    workspaceId: 'workspace-1',
    docId: 'doc-1',
    title: 'Session 1',
    pinned: false,
    messages: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    parentSessionId: null,
    promptName: 'Chat With AFFiNE AI',
    action: null,
    ...overrides,
  } as CopilotChatHistoryFragment;
}

async function* stream(chunks: string[]) {
  for (const chunk of chunks) {
    yield chunk;
  }
}

async function waitUntil(assertion: () => void) {
  for (let i = 0; i < 10; i++) {
    try {
      assertion();
      return;
    } catch {
      await Promise.resolve();
    }
  }
  assertion();
}

function createRequest(
  overrides: Partial<AIRequestService> = {}
): AIRequestService {
  return {
    getSessions: vi.fn().mockResolvedValue([]),
    getRecentSessions: vi.fn().mockResolvedValue([]),
    getSession: vi.fn().mockResolvedValue(null),
    createSessionWithHistory: vi.fn().mockResolvedValue(session()),
    updateSession: vi.fn().mockResolvedValue(undefined),
    cleanupSessions: vi.fn().mockResolvedValue(undefined),
    stopAnswer: vi.fn().mockResolvedValue(undefined),
    keepMessage: vi.fn().mockResolvedValue('kept'),
    getActiveEditorContext: vi.fn().mockReturnValue(undefined),
    cancelActiveEditorWork: vi.fn(),
    executeAction: vi.fn().mockResolvedValue(stream(['hello'])),
    waitForSelectedSources: vi.fn().mockResolvedValue(undefined),
    histories: {
      ids: vi.fn().mockResolvedValue([]),
    },
    ...overrides,
  } as unknown as AIRequestService;
}

function createRuntime(request = createRequest()) {
  return new AIChatRuntime({
    request,
    scope: docScope,
    strategy: new DocAIChatSessionStrategy(),
  });
}

describe('AIChatRuntime', () => {
  beforeEach(() => localStorage.clear());

  test('isolated requests send only their reviewed sources and leave the current composer unchanged', async () => {
    const request = createRequest({
      activateEditor: vi.fn(),
      executeAction: vi.fn(async (_action, options) => {
        options.onMessageCreated?.('saved');
        return stream(['answer']);
      }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'setComposerText',
      text: 'unrelated typed draft',
    });
    await runtime.dispatch({
      type: 'addAttachment',
      attachment: 'unrelated-file',
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'unrelated-document' },
    });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: { kind: 'tag', tagId: 'unrelated-tag', docIds: ['tag-document'] },
    });
    const before = runtime.getSnapshot().composer;
    const persisted = vi.fn();
    const accepted = vi.fn();
    await runtime.dispatch({
      type: 'send',
      contextMode: 'isolated',
      input: 'reviewed pending request',
      contexts: { selectedMarkdown: 'reviewed selection' },
      attachments: ['reviewed-image'],
      selectedSources: {
        docIds: ['reviewed-document'],
        blobIds: ['reviewed-file'],
      },
      onAccepted: accepted,
      onPersisted: persisted,
    });
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        input: 'reviewed pending request',
        contexts: { selectedMarkdown: 'reviewed selection' },
        attachments: ['reviewed-image', 'reviewed-file'],
        scopeSelectors: [{ kind: 'document', id: 'reviewed-document' }],
        focusSelectors: [],
        liveEditorContext: undefined,
      })
    );
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['reviewed-document'],
      expect.any(AbortSignal)
    );
    expect(request.activateEditor).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().composer).toEqual(before);
    expect(accepted).toHaveBeenCalledOnce();
    expect(persisted).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  test('an isolated request never falls back to unrelated typed content', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'setComposerText', text: 'must not send' });
    const accepted = vi.fn();
    await runtime.dispatch({
      type: 'send',
      contextMode: 'isolated',
      onAccepted: accepted,
    });
    expect(request.executeAction).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().composer.text).toBe('must not send');
    runtime.dispose();
  });

  test('isolated source failure and retry preserve unrelated selection state', async () => {
    const request = createRequest({
      waitForSelectedSources: vi
        .fn()
        .mockRejectedValueOnce(new Error('source unavailable'))
        .mockResolvedValue(undefined),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'setComposerText', text: 'other draft' });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'other-document' },
    });
    const before = runtime.getSnapshot().composer;
    await runtime.dispatch({
      type: 'send',
      contextMode: 'isolated',
      input: 'pending',
      selectedSources: { docIds: ['pending-document'], blobIds: [] },
    });
    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().composer).toEqual(before);
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        input: 'pending',
        scopeSelectors: [{ kind: 'document', id: 'pending-document' }],
        focusSelectors: [],
        attachments: [],
      })
    );
    expect(runtime.getSnapshot().composer).toEqual(before);
    runtime.dispose();
  });

  test('prepared isolated requests retain their explicit selection across later composer edits', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const contexts = { selectedMarkdown: 'reviewed selection' };
    const selectedSources = {
      docIds: ['reviewed-document'],
      blobIds: ['reviewed-file'],
    };
    const submit = runtime.prepareSend({
      type: 'send',
      contextMode: 'isolated',
      input: 'pending',
      contexts,
      selectedSources,
    });
    contexts.selectedMarkdown = 'changed selection';
    selectedSources.docIds[0] = 'changed-document';
    await runtime.dispatch({ type: 'setComposerText', text: 'later draft' });
    await runtime.dispatch({ type: 'addAttachment', attachment: 'later-file' });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: { kind: 'doc', docId: 'later-focus' },
    });
    const before = runtime.getSnapshot().composer;
    await submit();
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        contexts: { selectedMarkdown: 'reviewed selection' },
        scopeSelectors: [{ kind: 'document', id: 'reviewed-document' }],
        focusSelectors: [],
        attachments: ['reviewed-file'],
      })
    );
    expect(runtime.getSnapshot().composer).toEqual(before);
    runtime.dispose();
  });

  test('prepared recovered sources join normal validation and retain their original identities', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'manual-doc' },
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'blob', blobId: 'manual-blob' },
    });
    const selectedSources = {
      docIds: ['recovered-doc', 'manual-doc'],
      blobIds: ['recovered-blob', 'manual-blob'],
    };
    const submit = runtime.prepareSend({
      type: 'send',
      input: 'Recovered',
      selectedSources,
    });
    selectedSources.docIds[0] = 'later-doc';
    selectedSources.blobIds[0] = 'later-blob';
    await submit();
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['manual-doc', 'recovered-doc'],
      expect.any(AbortSignal)
    );
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        scopeSelectors: [
          { kind: 'document', id: 'manual-doc', name: undefined },
          { kind: 'document', id: 'recovered-doc' },
        ],
        attachments: ['manual-blob', 'recovered-blob'],
      })
    );
    runtime.dispose();
  });

  test('unavailable recovered documents cannot reach message creation or acknowledgement', async () => {
    const request = createRequest({
      waitForSelectedSources: vi
        .fn()
        .mockRejectedValue(new Error('Source unavailable')),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const persisted = vi.fn();
    await runtime.dispatch({
      type: 'send',
      input: 'Recovered',
      selectedSources: { docIds: ['unavailable-doc'], blobIds: ['attachment'] },
      onPersisted: persisted,
    });
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['unavailable-doc'],
      expect.any(AbortSignal)
    );
    expect(request.executeAction).not.toHaveBeenCalled();
    expect(persisted).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().status).toBe('error');
    runtime.dispose();
  });

  test.each(['ready', 'unavailable'] as const)(
    'explicit retry retains recovered source identities and rechecks %s sources',
    async readiness => {
      const request = createRequest();
      vi.mocked(request.executeAction).mockRejectedValueOnce(
        new Error('Network failed')
      );
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      const selectedSources = {
        docIds: ['original-doc'],
        blobIds: ['original-blob'],
      };
      await runtime.dispatch({
        type: 'send',
        input: 'Original request',
        selectedSources,
      });
      selectedSources.docIds[0] = 'new-doc';
      selectedSources.blobIds[0] = 'new-blob';
      if (readiness === 'unavailable')
        vi.mocked(request.waitForSelectedSources).mockRejectedValueOnce(
          new Error('Source unavailable')
        );
      const messageId = runtime.getSnapshot().messages.at(-1)!.id;
      await runtime.dispatch({ type: 'retry', messageId });
      expect(request.waitForSelectedSources).toHaveBeenCalledTimes(2);
      expect(request.waitForSelectedSources).toHaveBeenLastCalledWith(
        ['original-doc'],
        expect.any(AbortSignal)
      );
      expect(request.executeAction).toHaveBeenCalledTimes(
        readiness === 'ready' ? 2 : 1
      );
      expect(request.executeAction).toHaveBeenLastCalledWith(
        'chat',
        expect.objectContaining({
          attachments: ['original-blob'],
          scopeSelectors: [
            { kind: 'document', id: 'original-doc', name: undefined },
          ],
        })
      );
      runtime.dispose();
    }
  );

  test('prepared sends are single-use and retain the original input and preview bytes', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const accepted = vi.fn();
    const action = {
      type: 'send' as const,
      input: 'Original',
      onAccepted: accepted,
    };
    const submit = runtime.prepareSend(action);
    action.input = 'Changed';
    const previews = ['original-preview'];
    const sending = submit(previews);
    previews[0] = 'later-preview';
    await submit(['duplicate-preview']);
    await sending;
    await submit();
    expect(accepted).toHaveBeenCalledOnce();
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        input: 'Original',
        attachmentPreviews: ['original-preview'],
      })
    );
    runtime.dispose();
  });

  test.each(['stop', 'initialize', 'session', 'dispose', 'supersede'] as const)(
    '%s invalidates prepared sends before attachment work can dispatch',
    async transition => {
      const request = createRequest();
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      const accepted = vi.fn();
      const submit = runtime.prepareSend({
        type: 'send',
        input: 'Stale',
        onAccepted: accepted,
        selectedSources: { docIds: ['stale-doc'], blobIds: ['stale-blob'] },
      });
      if (transition === 'dispose') runtime.dispose();
      else if (transition === 'session')
        await runtime.dispatch({
          type: 'openSessionObject',
          session: session({ sessionId: 'other' }),
        });
      else if (transition === 'supersede')
        await runtime.dispatch({ type: 'send', input: 'Current' });
      else await runtime.dispatch({ type: transition });
      vi.mocked(request.executeAction).mockClear();
      await submit(['stale-preview']);
      expect(accepted).not.toHaveBeenCalled();
      expect(request.executeAction).not.toHaveBeenCalled();
      runtime.dispose();
    }
  );

  test('persistence callbacks wait for acknowledgement and run only once across a retry', async () => {
    const persisted = vi.fn();
    const accepted = vi.fn();
    const request = createRequest({
      executeAction: vi
        .fn()
        .mockRejectedValueOnce(new Error('Message unavailable'))
        .mockImplementationOnce(async (_action, options) => {
          expect(options.onPersisted).toBeUndefined();
          options.onMessageCreated('saved');
          options.onMessageCreated('saved');
          return stream(['answer']);
        }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'send',
      input: 'Question',
      onAccepted: accepted,
      onPersisted: persisted,
    });
    expect(accepted).toHaveBeenCalledOnce();
    expect(persisted).not.toHaveBeenCalled();
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(accepted).toHaveBeenCalledOnce();
    expect(persisted).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  test('an accepted message retries generation without resubmitting its payload or retaining local files', async () => {
    const request = createRequest({
      executeAction: vi
        .fn()
        .mockImplementationOnce(async (_action, options) => {
          options.onMessageCreated('persisted-message');
          throw new Error('Generation unavailable');
        })
        .mockResolvedValue(stream(['retried'])),
      withdrawMessage: vi.fn().mockResolvedValue('accepted'),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'send',
      input: 'Original request',
      contexts: { selectedMarkdown: 'Private selection' },
      attachments: [new File(['original'], 'original.txt')],
    });
    expect(runtime.getSnapshot().status).toBe('error');
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(runtime['retrySend']).toBeUndefined();
    const retry = vi.mocked(request.executeAction).mock.calls.at(-1)?.[1];
    expect(retry).toMatchObject({ retry: true, sessionId: 'session-1' });
    expect(retry?.input).toBeUndefined();
    expect(retry?.contexts).toBeUndefined();
    expect(retry?.attachments).toBeUndefined();
    expect(runtime.getSnapshot().status).toBe('success');
    runtime.dispose();
  });

  test.each([
    'initialize',
    'dispose',
    'new-session',
    'different-session',
  ] as const)('%s releases an unpersisted retry payload', async transition => {
    const request = createRequest({
      executeAction: vi.fn().mockRejectedValue(new Error('Unavailable')),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    if (transition === 'new-session')
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({
          messages: [
            {
              id: 'existing',
              role: 'user',
              content: 'Existing question',
              createdAt: new Date().toISOString(),
              attachments: null,
              scopeSnapshot: null,
              streamObjects: null,
            },
          ],
        }),
      });
    await runtime.dispatch({
      type: 'send',
      input: 'Private request',
      contexts: { selectedMarkdown: 'Private selection' },
    });
    expect(runtime['retrySend']).toBeDefined();
    if (transition === 'dispose') runtime.dispose();
    else if (transition === 'initialize')
      await runtime.dispatch({ type: 'initialize' });
    else if (transition === 'new-session')
      await runtime.dispatch({ type: 'createNewSession' });
    else
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({ sessionId: 'different-session' }),
      });
    expect(runtime['retrySend']).toBeUndefined();
    runtime.dispose();
  });

  test('a late acknowledgement cannot discard a newer unpersisted retry payload', async () => {
    const acknowledgements: (() => void)[] = [];
    const request = createRequest({
      executeAction: vi.fn().mockImplementation(async (_action, options) => {
        acknowledgements.push(options.onMessageCreated);
        throw new Error('Unavailable');
      }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'send',
      input: 'First request',
      contexts: { selectedMarkdown: 'First selection' },
    });
    await runtime.dispatch({
      type: 'send',
      input: 'Second request',
      contexts: { selectedMarkdown: 'Second selection' },
    });
    acknowledgements[0]();
    expect(runtime['retrySend']).toBeDefined();
    vi.mocked(request.executeAction).mockResolvedValueOnce(stream(['retried']));
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(request.executeAction).toHaveBeenLastCalledWith(
      'chat',
      expect.objectContaining({
        input: 'Second request',
        contexts: { selectedMarkdown: 'Second selection' },
      })
    );
    expect(runtime['retrySend']).toBeUndefined();
    runtime.dispose();
  });

  test.each(['session', 'sources', 'message'] as const)(
    'retry after a %s preparation failure retains the original payload rather than the next draft',
    async failure => {
      const request = createRequest();
      if (failure === 'session')
        vi.mocked(request.createSessionWithHistory).mockRejectedValueOnce(
          new Error('Unavailable')
        );
      if (failure === 'sources')
        vi.mocked(request.waitForSelectedSources).mockRejectedValueOnce(
          new Error('Unavailable')
        );
      if (failure === 'message')
        vi.mocked(request.executeAction).mockRejectedValueOnce(
          new Error('Unavailable')
        );
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      const attachment = new File(['original'], 'original.txt');
      await runtime.dispatch({ type: 'addAttachment', attachment });
      await runtime.dispatch({
        type: 'addScopeSelector',
        item: { kind: 'doc', docId: 'original-doc' },
      });
      await runtime.dispatch({
        type: 'send',
        input: 'Original request',
        contexts: { selectedMarkdown: 'Original selection' },
        routeTargetId: 'original-route',
      });
      expect(runtime.getSnapshot().status).toBe('error');
      await runtime.dispatch({ type: 'setComposerText', text: 'Next draft' });
      await runtime.dispatch({ type: 'removeAttachment', index: 0 });
      await runtime.dispatch({
        type: 'removeScopeSelector',
        item: { kind: 'doc', docId: 'original-doc' },
      });
      await runtime.dispatch({
        type: 'addScopeSelector',
        item: { kind: 'doc', docId: 'next-doc' },
      });
      await runtime.dispatch({ type: 'retry', messageId: '' });
      expect(request.executeAction).toHaveBeenLastCalledWith(
        'chat',
        expect.objectContaining({
          input: 'Original request',
          contexts: { selectedMarkdown: 'Original selection' },
          attachments: [attachment],
          scopeSelectors: [
            { kind: 'document', id: 'original-doc', name: undefined },
          ],
          routeTargetId: 'original-route',
        })
      );
      expect(
        vi.mocked(request.executeAction).mock.calls.at(-1)?.[1].retry
      ).not.toBe(true);
      expect(runtime.getSnapshot().composer.text).toBe('Next draft');
      expect(runtime.getSnapshot().composer.scopeSelection.items).toMatchObject(
        [{ kind: 'doc', docId: 'next-doc' }]
      );
      runtime.dispose();
    }
  );

  test('an explicit empty send cannot reuse the previous composer text', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'setComposerText', text: 'Previous draft' });
    await runtime.dispatch({ type: 'send', input: '' });
    expect(request.createSessionWithHistory).not.toHaveBeenCalled();
    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().composer.text).toBe('Previous draft');
    runtime.dispose();
  });

  test.each(['pending', 'retry'] as const)(
    '%s send cannot clear a newer draft restored to the same text',
    async mode => {
      const request = createRequest();
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      await runtime.dispatch({ type: 'setComposerText', text: 'Original' });
      const submit = runtime.prepareSend({ type: 'send' });
      if (mode === 'retry') {
        vi.mocked(request.executeAction).mockRejectedValueOnce(
          new Error('Unavailable')
        );
        await submit();
      }
      await runtime.dispatch({ type: 'setComposerText', text: 'Changed' });
      await runtime.dispatch({ type: 'setComposerText', text: 'Original' });
      if (mode === 'retry')
        await runtime.dispatch({ type: 'retry', messageId: '' });
      else await submit();
      expect(runtime.getSnapshot().status).toBe('success');
      expect(runtime.getSnapshot().composer.text).toBe('Original');
      runtime.dispose();
    }
  );

  test.each([
    'append-duplicate',
    'remove-and-restore',
    'remove-first',
    'remove-second',
  ] as const)('attachment occurrence ownership survives %s', async edit => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const attachment = new File(['same bytes'], 'same.txt');
    await runtime.dispatch({ type: 'addAttachment', attachment });
    const submit = runtime.prepareSend({ type: 'send', input: 'Question' });
    if (edit === 'remove-and-restore')
      await runtime.dispatch({ type: 'removeAttachment', index: 0 });
    await runtime.dispatch({ type: 'addAttachment', attachment });
    if (edit === 'remove-first' || edit === 'remove-second')
      await runtime.dispatch({
        type: 'removeAttachment',
        index: edit === 'remove-first' ? 0 : 1,
      });
    await submit();
    expect(runtime.getSnapshot().composer.attachments).toEqual(
      edit === 'remove-second' ? [] : [attachment]
    );
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ attachments: [attachment] })
    );
    runtime.dispose();
  });

  test.each(['replace', 'remove-and-restore'] as const)(
    'scope selection ownership survives same-object %s',
    async edit => {
      const runtime = createRuntime();
      await runtime.dispatch({ type: 'initialize' });
      const item = { kind: 'doc' as const, docId: 'selected-doc' };
      await runtime.dispatch({ type: 'addScopeSelector', item });
      const submit = runtime.prepareSend({ type: 'send', input: 'Question' });
      if (edit === 'remove-and-restore')
        await runtime.dispatch({ type: 'removeScopeSelector', item });
      await runtime.dispatch({ type: 'addScopeSelector', item });
      await submit();
      expect(runtime.getSnapshot().composer.scopeSelection.items).toEqual([
        item,
      ]);
      runtime.dispose();
    }
  );

  test('removing a file scope preserves independently added identical attachments', async () => {
    const runtime = createRuntime();
    const attachment = new File(['same bytes'], 'same.txt');
    const first = { kind: 'file' as const, file: attachment, fileId: 'first' };
    const second = {
      kind: 'file' as const,
      file: attachment,
      fileId: 'second',
    };
    await runtime.dispatch({ type: 'addAttachment', attachment });
    await runtime.dispatch({ type: 'addScopeSelector', item: first });
    await runtime.dispatch({ type: 'addScopeSelector', item: second });
    await runtime.dispatch({ type: 'removeScopeSelector', item: first });
    expect(runtime.getSnapshot().composer.attachments).toEqual([
      attachment,
      attachment,
    ]);
    expect(runtime.getSnapshot().composer.scopeSelection.items).toEqual([
      second,
    ]);
    runtime.dispose();
  });

  test('replacing a file scope replaces only its owned attachment', async () => {
    const runtime = createRuntime();
    const original = new File(['original'], 'source.txt');
    const replacement = new File(['replacement'], 'source.txt');
    await runtime.dispatch({ type: 'addAttachment', attachment: original });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'file', fileId: 'source', file: original },
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'file', fileId: 'source', file: replacement },
    });
    expect(runtime.getSnapshot().composer.attachments).toEqual([
      original,
      replacement,
    ]);
    await runtime.dispatch({ type: 'removeAttachment', index: 1 });
    expect(runtime.getSnapshot().composer.attachments).toEqual([original]);
    expect(runtime.getSnapshot().composer.scopeSelection.items).toEqual([]);
    runtime.dispose();
  });

  test.each(['blob', 'blob-id'] as const)(
    'a re-added %s attachment is a new composer occurrence',
    async kind => {
      const runtime = createRuntime();
      await runtime.dispatch({ type: 'initialize' });
      const attachment = kind === 'blob' ? new Blob(['bytes']) : 'blob-id';
      await runtime.dispatch({ type: 'addAttachment', attachment });
      const submit = runtime.prepareSend({ type: 'send', input: 'Question' });
      await runtime.dispatch({ type: 'removeAttachment', index: 0 });
      await runtime.dispatch({ type: 'addAttachment', attachment });
      await submit();
      expect(runtime.getSnapshot().composer.attachments).toEqual([attachment]);
      runtime.dispose();
    }
  );

  test('stream completion consumes only the captured composer occurrences', async () => {
    const pending = Promise.withResolvers<void>();
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue({
        async *[Symbol.asyncIterator]() {
          yield 'partial';
          await pending.promise;
          yield ' final';
        },
      }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const attachment = new File(['bytes'], 'source.txt');
    const item = { kind: 'blob' as const, blobId: 'original-blob' };
    await runtime.dispatch({ type: 'setComposerText', text: 'Question' });
    await runtime.dispatch({ type: 'addAttachment', attachment });
    await runtime.dispatch({ type: 'addScopeSelector', item });
    const sending = runtime.dispatch({ type: 'send' });
    await vi.waitFor(() =>
      expect(runtime.getSnapshot().status).toBe('transmitting')
    );
    await runtime.dispatch({ type: 'setComposerText', text: 'Changed' });
    await runtime.dispatch({ type: 'setComposerText', text: 'Question' });
    await runtime.dispatch({ type: 'addAttachment', attachment });
    await runtime.dispatch({ type: 'removeScopeSelector', item });
    await runtime.dispatch({ type: 'addScopeSelector', item });
    pending.resolve();
    await sending;
    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().composer).toMatchObject({
      text: 'Question',
      attachments: [attachment, 'original-blob'],
      scopeSelection: { items: [item] },
    });
    runtime.dispose();
  });

  test('unrelated preference edits do not retain already consumed draft content', async () => {
    const runtime = createRuntime();
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'setComposerText', text: 'Question' });
    await runtime.dispatch({ type: 'addAttachment', attachment: 'old-blob' });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'old-doc' },
    });
    const submit = runtime.prepareSend({ type: 'send' });
    await runtime.dispatch({ type: 'setReasoning', reasoning: true });
    await runtime.dispatch({
      type: 'setRouteTarget',
      routeTargetId: 'next-route',
    });
    await submit();
    expect(runtime.getSnapshot().composer).toMatchObject({
      text: '',
      attachments: [],
      scopeSelection: { items: [] },
      reasoning: true,
      routeTargetId: 'next-route',
    });
    runtime.dispose();
  });

  test('scope initialization drops old attachment ownership before the next send', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'addAttachment', attachment: 'old-blob' });
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'addAttachment', attachment: 'new-blob' });
    await runtime.dispatch({ type: 'send', input: 'Question' });
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ attachments: ['new-blob'] })
    );
    expect(runtime.getSnapshot().composer.attachments).toEqual([]);
    runtime.dispose();
  });

  test('scope registration owns selector metadata instead of retaining the caller object', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const item = {
      kind: 'tag' as const,
      tagId: 'original',
      name: 'Original',
      docIds: ['original-doc'],
    };
    await runtime.dispatch({ type: 'addScopeSelector', item });
    item.tagId = 'changed';
    item.name = 'Changed';
    item.docIds.push('changed-doc');
    await runtime.dispatch({ type: 'send', input: 'Question' });
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        scopeSelectors: [{ kind: 'tag', id: 'original', name: 'Original' }],
      })
    );
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['original-doc'],
      expect.any(AbortSignal)
    );
    runtime.dispose();
  });

  test('a pending send retains its captured sources and preserves the next composer edits', async () => {
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      createSessionWithHistory: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const originalAttachment = new File(['original'], 'original.txt');
    const nextAttachment = new File(['next'], 'next.txt');
    await runtime.dispatch({
      type: 'setComposerText',
      text: 'Original prompt',
    });
    await runtime.dispatch({
      type: 'addAttachment',
      attachment: originalAttachment,
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'original-doc' },
    });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: {
        kind: 'tag',
        tagId: 'original-tag',
        docIds: ['original-tag-doc'],
      },
    });
    const contexts = {
      docs: [],
      files: [],
      selectedMarkdown: 'Original selection',
    };
    const sending = runtime.dispatch({ type: 'send', contexts });
    await waitUntil(() =>
      expect(request.createSessionWithHistory).toHaveBeenCalledOnce()
    );
    contexts.selectedMarkdown = 'Later selection';
    await runtime.dispatch({ type: 'setComposerText', text: 'Next prompt' });
    await runtime.dispatch({ type: 'removeAttachment', index: 0 });
    await runtime.dispatch({
      type: 'addAttachment',
      attachment: nextAttachment,
    });
    await runtime.dispatch({
      type: 'removeScopeSelector',
      item: { kind: 'doc', docId: 'original-doc' },
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'next-doc' },
    });
    await runtime.dispatch({
      type: 'removeFocusSelector',
      item: { kind: 'tag', tagId: 'original-tag', docIds: [] },
    });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: { kind: 'doc', docId: 'next-focus-doc' },
    });
    pending.resolve(session());
    await sending;
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        input: 'Original prompt',
        contexts: {
          docs: [],
          files: [],
          selectedMarkdown: 'Original selection',
        },
        attachments: [originalAttachment],
        scopeSelectors: [
          { kind: 'document', id: 'original-doc', name: undefined },
        ],
        focusSelectors: [{ kind: 'tag', id: 'original-tag', name: undefined }],
      })
    );
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['original-doc', 'original-tag-doc'],
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().composer).toMatchObject({
      text: 'Next prompt',
      attachments: [nextAttachment],
      scopeSelection: { items: [{ kind: 'doc', docId: 'next-doc' }] },
      focus: { items: [{ kind: 'doc', docId: 'next-focus-doc' }] },
    });
    runtime.dispose();
  });

  test.each(['send', 'retry'] as const)(
    '%s awaits successful completion work without exposing its diagnostic',
    async action => {
      const request = createRequest();
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      const pending = Promise.withResolvers<void>();
      const completed = vi.fn().mockReturnValue(pending.promise);
      const report = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let settled = false;
      const sending = runtime
        .dispatch(
          action === 'send'
            ? { type: 'send', input: 'question', onCompleted: completed }
            : { type: 'retry', messageId: '', onCompleted: completed }
        )
        .then(() => {
          settled = true;
        });
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(settled).toBe(false);
      pending.reject(new Error('Private persistence error'));
      await sending;
      expect(runtime.getSnapshot().status).toBe('success');
      expect(report).toHaveBeenCalledExactlyOnceWith(
        'AI chat completion could not be saved.'
      );
      report.mockRestore();
      runtime.dispose();
    }
  );

  test.each(['close', 'create', 'replace', 'stop'] as const)(
    '%s clears selected-source synchronization without a stale completion',
    async transition => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        waitForSelectedSources: vi.fn().mockReturnValue(pending.promise),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      await runtime.dispatch({
        type: 'addScopeSelector',
        item: { kind: 'doc', docId: 'selected-doc' },
      });
      const sending = runtime.dispatch({ type: 'send', input: 'question' });
      await waitUntil(() =>
        expect(request.waitForSelectedSources).toHaveBeenCalledOnce()
      );
      const signal = vi.mocked(request.waitForSelectedSources).mock.calls[0][1];
      expect(runtime.getSnapshot().composer.scopeSelection.syncing).toBe(true);
      if (transition === 'create') await runtime.createSession();
      else if (transition === 'close')
        await runtime.dispatch({ type: 'closeTab', tabId: 'session-1' });
      else if (transition === 'replace')
        await runtime.dispatch({
          type: 'openSessionObject',
          session: session({ sessionId: 'session-2' }),
        });
      else await runtime.dispatch({ type: 'stop' });
      expect(signal?.aborted).toBe(true);
      expect(runtime.getSnapshot().composer.scopeSelection.syncing).toBe(false);
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await sending;
      expect(runtime.getSnapshot()).toBe(snapshot);
      expect(request.executeAction).not.toHaveBeenCalled();
      runtime.dispose();
    }
  );

  test('Stop cannot settle a new operation started by an abort listener', async () => {
    const first = Promise.withResolvers<CopilotChatHistoryFragment>();
    const next = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(next.promise),
    });
    const runtime = createRuntime(request);
    const creating = runtime.createSession();
    let replacement: Promise<unknown> | undefined;
    vi.mocked(
      request.createSessionWithHistory
    ).mock.calls[0][1]?.addEventListener(
      'abort',
      () => {
        replacement = runtime.createSession();
      },
      { once: true }
    );
    await runtime.dispatch({ type: 'stop' });
    expect(runtime.getSnapshot().status).toBe('loading');
    expect(runtime.getSnapshot().uiPolicy.canSend).toBe(false);
    expect(
      vi.mocked(request.createSessionWithHistory).mock.calls[1][1]?.aborted
    ).toBe(false);
    next.resolve(session({ sessionId: 'replacement' }));
    await replacement;
    first.resolve(session());
    await creating;
    expect(runtime.getSnapshot().activeSessionId).toBe('replacement');
    runtime.dispose();
  });

  test('a later scope reset from a mutation abort listener owns initialization', async () => {
    const pending = Promise.withResolvers<void>();
    const request = createRequest({
      updateSession: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'openSessionObject', session: session() });
    const pinning = runtime.dispatch({ type: 'togglePinActiveSession' });
    let replacement: Promise<void> | undefined;
    vi.mocked(request.updateSession).mock.calls[0][1]?.addEventListener(
      'abort',
      () => {
        replacement = runtime.dispatch({
          type: 'initialize',
          scope: { ...docScope, docId: 'latest-doc' },
        });
      },
      { once: true }
    );
    await runtime.dispatch({
      type: 'initialize',
      scope: { ...docScope, docId: 'obsolete-doc' },
    });
    await replacement;
    expect(runtime.getSnapshot().scope).toEqual({
      ...docScope,
      docId: 'latest-doc',
    });
    expect(
      vi.mocked(request.getSessions).mock.calls.map(call => call[1])
    ).toEqual([undefined, 'latest-doc']);
    pending.resolve();
    await pinning;
    runtime.dispose();
  });

  test.each(['send', 'retry'] as const)(
    '%s cannot mark a replacement session transmitting from an old chunk',
    async action => {
      const request = createRequest();
      const runtime = createRuntime(request);
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({
          messages: [
            {
              id: 'message-1',
              role: 'assistant',
              content: 'previous',
              createdAt: new Date().toISOString(),
              attachments: [],
              streamObjects: [],
              scopeSnapshot: null,
            },
          ],
        }),
      });
      const unsubscribe = runtime.subscribe(() => {
        if (runtime.getSnapshot().messages.at(-1)?.content !== 'hello') return;
        unsubscribe();
        void runtime.dispatch({
          type: 'openSessionObject',
          session: session({ sessionId: 'replacement' }),
        });
      });
      await runtime.dispatch(
        action === 'send'
          ? { type: 'send', input: 'question' }
          : { type: 'retry', messageId: 'message-1' }
      );
      expect(runtime.getSnapshot().activeSessionId).toBe('replacement');
      expect(runtime.getSnapshot().status).toBe('idle');
      runtime.dispose();
    }
  );

  test.each([true, false])(
    'cancellation from the source-sync %s subscriber prevents subsequent transport',
    async syncing => {
      const request = createRequest();
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      await runtime.dispatch({
        type: 'addScopeSelector',
        item: { kind: 'doc', docId: 'selected-doc' },
      });
      let started = false;
      const unsubscribe = runtime.subscribe(() => {
        started ||= runtime.getSnapshot().composer.scopeSelection.syncing;
        if (
          !started ||
          runtime.getSnapshot().composer.scopeSelection.syncing !== syncing
        )
          return;
        unsubscribe();
        void runtime.dispatch({ type: 'stop' });
      });
      await runtime.dispatch({ type: 'send', input: 'question' });
      expect(request.waitForSelectedSources).toHaveBeenCalledTimes(
        syncing ? 0 : 1
      );
      expect(request.executeAction).not.toHaveBeenCalled();
      expect(runtime.getSnapshot().composer.scopeSelection.syncing).toBe(false);
      runtime.dispose();
    }
  );

  test('initial transport callbacks cannot overwrite a newer scope reset', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    let replacement: Promise<void> | undefined;
    vi.mocked(request.getSessions).mockImplementationOnce(async () => {
      replacement = runtime.dispatch({
        type: 'initialize',
        scope: { ...docScope, docId: 'latest-doc' },
      });
      return [];
    });
    await runtime.dispatch({ type: 'initialize' });
    await replacement;
    expect(runtime.getSnapshot().scope).toEqual({
      ...docScope,
      docId: 'latest-doc',
    });
    expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(true);
    runtime.dispose();
  });

  test('reset publishes the new scope before aborted work can start another operation', async () => {
    const mutation = Promise.withResolvers<void>();
    const creation = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      updateSession: vi.fn().mockReturnValue(mutation.promise),
      createSessionWithHistory: vi.fn().mockReturnValue(creation.promise),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'openSessionObject', session: session() });
    await runtime.dispatch({
      type: 'setComposerText',
      text: 'Previous account draft',
    });
    const pinning = runtime.dispatch({ type: 'togglePinActiveSession' });
    let replacement: Promise<unknown> | undefined;
    vi.mocked(request.updateSession).mock.calls[0][1]?.addEventListener(
      'abort',
      () => {
        replacement = runtime.createSession();
      },
      { once: true }
    );
    await runtime.dispatch({
      type: 'initialize',
      scope: { ...docScope, docId: 'latest-doc' },
    });
    expect(request.createSessionWithHistory).toHaveBeenCalledWith(
      expect.objectContaining({ docId: 'latest-doc' }),
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().composer.text).toBe('');
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().messages).toEqual([]);
    creation.resolve(
      session({ sessionId: 'replacement', docId: 'latest-doc' })
    );
    mutation.resolve();
    await Promise.all([pinning, replacement]);
    expect(runtime.getSnapshot().activeSessionId).toBe('replacement');
    runtime.dispose();
  });

  test.each(['initial', 'popup'] as const)(
    'replacement %s history owns its controller before aborting the previous read',
    async historyKind => {
      const first = Promise.withResolvers<CopilotChatHistoryFragment[]>();
      const next = Promise.withResolvers<CopilotChatHistoryFragment[]>();
      const request = createRequest({
        getSessions: vi
          .fn()
          .mockReturnValueOnce(first.promise)
          .mockReturnValueOnce(next.promise),
      });
      const runtime = createRuntime(request);
      const load = () =>
        historyKind === 'initial'
          ? runtime.loadInitialSession()
          : runtime.dispatch({ type: 'refreshHistory' });
      const original = load();
      let replacement: ReturnType<typeof load> | undefined;
      vi.mocked(request.getSessions).mock.calls[0][3]?.addEventListener(
        'abort',
        () => {
          replacement = load();
        },
        { once: true }
      );
      const superseded = load();
      expect(request.getSessions).toHaveBeenCalledTimes(2);
      const replacementSignal = vi.mocked(request.getSessions).mock.calls[1][3];
      expect(replacementSignal?.aborted).toBe(false);
      runtime.dispose();
      expect(replacementSignal?.aborted).toBe(true);
      first.resolve([]);
      next.resolve([]);
      await Promise.all([original, superseded, replacement]);
    }
  );

  test('a source-error subscriber cannot contaminate its replacement session', async () => {
    const request = createRequest({
      waitForSelectedSources: vi
        .fn()
        .mockRejectedValue(new Error('Source unavailable')),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'openSessionObject', session: session() });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'selected-doc' },
    });
    const unsubscribe = runtime.subscribe(() => {
      if (!runtime.getSnapshot().composer.scopeSelection.error) return;
      unsubscribe();
      void runtime.dispatch({
        type: 'openSessionObject',
        session: session({ sessionId: 'replacement' }),
      });
    });
    await runtime.dispatch({ type: 'send', input: 'question' });
    expect(runtime.getSnapshot()).toMatchObject({
      activeSessionId: 'replacement',
      status: 'idle',
      error: null,
    });
    runtime.dispose();
  });

  test.each(['stop', 'replace', 'scope', 'dispose'] as const)(
    'pending session history is canceled by %s without publishing a late failure',
    async reason => {
      const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
      const request = createRequest({
        getSession: vi.fn().mockReturnValue(pending.promise),
      });
      const runtime = createRuntime(request);
      const completion = runtime.dispatch({
        type: 'openSession',
        sessionId: 'old-session',
      });
      const signal = vi.mocked(request.getSession).mock.calls[0][2];
      expect(signal?.aborted).toBe(false);
      expect(runtime.getSnapshot().uiPolicy.canSend).toBe(false);
      if (reason === 'dispose') runtime.dispose();
      else if (reason === 'replace')
        await runtime.dispatch({
          type: 'openSessionObject',
          session: session(),
        });
      else if (reason === 'scope')
        await runtime.dispatch({
          type: 'initialize',
          scope: { ...docScope, docId: 'other-doc' },
        });
      else await runtime.dispatch({ type: 'stop' });
      expect(signal?.aborted).toBe(true);
      const snapshot = runtime.getSnapshot();
      pending.reject(new Error('Private history diagnostic'));
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('closing a tab whose history is loading cannot reopen it later', async () => {
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      getSession: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2' }),
    });
    await runtime.dispatch({ type: 'openSessionObject', session: session() });
    const loading = runtime.dispatch({
      type: 'openSession',
      sessionId: 'session-2',
    });
    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });
    const snapshot = runtime.getSnapshot();
    expect(snapshot.activeSessionId).toBe('session-1');
    expect(snapshot.status).toBe('idle');
    expect(vi.mocked(request.getSession).mock.calls[0][2]?.aborted).toBe(true);
    pending.resolve(session({ sessionId: 'session-2' }));
    await loading;
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(snapshot.tabs.map(tab => tab.id)).toEqual(['session-1']);
    runtime.dispose();
  });

  test('closing another tab during fallback loading does not resurrect it', async () => {
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      getSession: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    for (const sessionId of ['session-1', 'session-2', 'session-3']) {
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({ sessionId }),
      });
    }
    const closing = runtime.dispatch({ type: 'closeTab', tabId: 'session-3' });
    await runtime.dispatch({ type: 'closeTab', tabId: 'session-1' });
    pending.resolve(session({ sessionId: 'session-2' }));
    await closing;
    expect(runtime.getSnapshot().tabs.map(tab => tab.id)).toEqual([
      'session-2',
    ]);
    runtime.dispose();
  });

  test('missing fallback history does not retain a nonexistent active session', async () => {
    const runtime = createRuntime();
    await runtime.dispatch({ type: 'openSessionObject', session: session() });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2' }),
    });
    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().tabs.map(tab => tab.kind)).toEqual(['draft']);
    expect(runtime.getSnapshot().status).toBe('idle');
    runtime.dispose();
  });

  test.each(['ids', 'binding', 'reloading'] as const)(
    'session replacement aborts %s finalization and cannot bind its new session',
    async stage => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        updateSession: vi.fn().mockImplementation(async () => {
          if (stage === 'binding') await pending.promise;
        }),
        getSession: vi.fn().mockImplementation(async () => {
          if (stage === 'reloading') await pending.promise;
          return session();
        }),
      });
      vi.mocked(request.histories.ids).mockImplementation(async () => {
        if (stage === 'ids') await pending.promise;
        return [];
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({ docId: null }),
      });
      const completion = runtime.dispatch({ type: 'send', input: 'question' });
      const transport =
        stage === 'ids'
          ? request.histories.ids
          : stage === 'binding'
            ? request.updateSession
            : request.getSession;
      await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
      const signal =
        stage === 'ids'
          ? vi.mocked(request.histories.ids).mock.calls[0][3]
          : stage === 'binding'
            ? vi.mocked(request.updateSession).mock.calls[0][1]
            : vi.mocked(request.getSession).mock.calls[0][2];
      expect(signal).toBe(
        vi.mocked(request.executeAction).mock.calls[0][1].signal
      );
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({ sessionId: 'session-2', docId: null }),
      });
      expect(signal?.aborted).toBe(true);
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      expect(request.updateSession).toHaveBeenCalledTimes(
        stage === 'ids' ? 0 : 1
      );
      expect(request.getSession).toHaveBeenCalledTimes(
        stage === 'reloading' ? 1 : 0
      );
      runtime.dispose();
    }
  );

  test.each(['pin', 'delete'] as const)(
    'scope reset aborts the %s mutation transport',
    async action => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        updateSession: vi.fn().mockReturnValue(pending.promise),
        cleanupSessions: vi.fn().mockReturnValue(pending.promise),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      const completion = runtime.dispatch(
        action === 'pin'
          ? { type: 'togglePinActiveSession' }
          : { type: 'deleteSession', sessionId: 'session-1' }
      );
      const signal =
        action === 'pin'
          ? vi.mocked(request.updateSession).mock.calls[0][1]
          : vi.mocked(request.cleanupSessions).mock.calls[0][1];
      await runtime.dispatch({ type: 'initialize' });
      expect(signal?.aborted).toBe(true);
      const snapshot = runtime.getSnapshot();
      pending.reject(new Error('Private mutation diagnostic'));
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test.each(['send', 'open', 'create'] as const)(
    '%s does not start transport after a loading subscriber disposes the runtime',
    async action => {
      const request = createRequest();
      const runtime = createRuntime(request);
      const accepted = vi.fn();
      runtime.subscribe(() => {
        if (runtime.getSnapshot().status === 'loading') runtime.dispose();
      });
      if (action === 'create') await runtime.createSession();
      else if (action === 'open')
        await runtime.dispatch({ type: 'openSession', sessionId: 'session-1' });
      else
        await runtime.dispatch({
          type: 'send',
          input: 'question',
          onAccepted: accepted,
        });
      expect(request.getSession).not.toHaveBeenCalled();
      expect(request.createSessionWithHistory).not.toHaveBeenCalled();
      expect(request.executeAction).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
    }
  );

  test.each(['replace', 'close'] as const)(
    '%s session cancels the previous stream and delegated editor work',
    async transition => {
      const pending = Promise.withResolvers<void>();
      const replacement = session({ sessionId: 'session-2' });
      const request = createRequest({
        getSession: vi.fn().mockResolvedValue(replacement),
        executeAction: vi.fn().mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            await pending.promise;
            yield 'obsolete answer';
          },
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({
        type: 'openSessionObject',
        session: replacement,
      });
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      const completion = runtime.dispatch({ type: 'send', input: 'question' });
      await waitUntil(() =>
        expect(request.executeAction).toHaveBeenCalledOnce()
      );
      const signal = vi.mocked(request.executeAction).mock.calls[0][1].signal;
      vi.mocked(request.cancelActiveEditorWork).mockClear();
      if (transition === 'replace') {
        await runtime.dispatch({
          type: 'openSessionObject',
          session: replacement,
        });
      } else {
        await runtime.dispatch({ type: 'closeTab', tabId: 'session-1' });
      }
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await completion;
      expect(signal?.aborted).toBe(true);
      expect(request.cancelActiveEditorWork).toHaveBeenCalled();
      expect(snapshot.status).toBe('idle');
      expect(snapshot.activeSessionId).toBe('session-2');
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('public session creation cannot replace a newer same-scope session', async () => {
    const pending = Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      createSessionWithHistory: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    const completion = runtime.createSession();
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2' }),
    });
    const snapshot = runtime.getSnapshot();
    pending.resolve(session());
    expect(await completion).toBeUndefined();
    expect(runtime.getSnapshot()).toBe(snapshot);
    runtime.dispose();
  });

  test('disposed runtimes cannot restart requests or accept new subscriptions', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    runtime.dispose();
    const snapshot = runtime.getSnapshot();
    const listener = vi.fn();
    const unsubscribe = runtime.subscribe(listener);
    await runtime.dispatch({ type: 'setComposerText', text: 'after disposal' });
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'after disposal' });
    expect(await runtime.createSession()).toBeUndefined();
    expect(await runtime.loadInitialSession()).toBeNull();
    runtime.dispose();
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(request.getSessions).not.toHaveBeenCalled();
    expect(request.createSessionWithHistory).not.toHaveBeenCalled();
    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot()).toBe(snapshot);
  });

  test.each(['send', 'retry'] as const)(
    'a late %s editor activation cannot start generation after scope reset',
    async type => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        activateEditor: vi.fn().mockReturnValueOnce(pending.promise),
      });
      const runtime = createRuntime(request);
      if (type === 'retry')
        await runtime.dispatch({
          type: 'openSessionObject',
          session: session(),
        });
      const completion =
        type === 'send'
          ? runtime.dispatch({ type: 'send', input: 'old question' })
          : runtime.dispatch({ type: 'retry', messageId: 'message-1' });
      await waitUntil(() =>
        expect(request.activateEditor).toHaveBeenCalledOnce()
      );
      await runtime.dispatch({
        type: 'initialize',
        scope: {
          kind: 'doc',
          workspaceId: 'other-workspace',
          docId: 'other-doc',
        },
      });
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await completion;
      expect(request.executeAction).not.toHaveBeenCalled();
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('a late message-id refresh cannot change a reset chat or bind its new session', async () => {
    const pending = Promise.withResolvers<BlockSuitePresets.AIHistoryIds[]>();
    const request = createRequest();
    vi.mocked(request.histories.ids).mockReturnValueOnce(pending.promise);
    const runtime = createRuntime(request);
    const completion = runtime.dispatch({
      type: 'send',
      input: 'old question',
    });
    await vi.waitFor(() =>
      expect(request.histories.ids).toHaveBeenCalledOnce()
    );
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'new-session', docId: null }),
    });
    const snapshot = runtime.getSnapshot();
    pending.resolve([
      { messages: [{ id: 'old-message' }] },
    ] as BlockSuitePresets.AIHistoryIds[]);
    await completion;
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(request.updateSession).not.toHaveBeenCalled();
    runtime.dispose();
  });

  test.each(['binding', 'reloading'] as const)(
    'a late session %s cannot reopen a session after scope reset',
    async stage => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        updateSession: vi.fn().mockImplementation(async () => {
          if (stage === 'binding') await pending.promise;
        }),
        getSession: vi.fn().mockImplementation(async () => {
          await pending.promise;
          return session({ docId: 'old-doc' });
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({
        type: 'openSessionObject',
        session: session({ docId: null }),
      });
      const completion = runtime.dispatch({
        type: 'send',
        input: 'old question',
      });
      await vi.waitFor(() =>
        expect(
          stage === 'binding' ? request.updateSession : request.getSession
        ).toHaveBeenCalledOnce()
      );
      await runtime.dispatch({
        type: 'initialize',
        scope: {
          kind: 'doc',
          workspaceId: 'other-workspace',
          docId: 'other-doc',
        },
      });
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      expect(request.getSession).toHaveBeenCalledTimes(
        stage === 'binding' ? 0 : 1
      );
      runtime.dispose();
    }
  );

  test.each(['initialize', 'setScope'] as const)(
    '%s cancels active generation and editor work before resetting the chat',
    async type => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        executeAction: vi.fn().mockResolvedValue({
          async *[Symbol.asyncIterator]() {
            await pending.promise;
            yield 'old response';
          },
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      const sending = runtime.dispatch({ type: 'send', input: 'old question' });
      await waitUntil(() =>
        expect(request.executeAction).toHaveBeenCalledOnce()
      );
      const signal = vi.mocked(request.executeAction).mock.calls[0][1]?.signal;
      expect(signal?.aborted).toBe(false);
      vi.mocked(request.cancelActiveEditorWork).mockClear();
      await runtime.dispatch({
        type,
        scope: { ...docScope, docId: 'other-doc' },
      });
      expect(signal?.aborted).toBe(true);
      expect(request.cancelActiveEditorWork).toHaveBeenCalledOnce();
      const snapshot = runtime.getSnapshot();
      expect(snapshot.messages).toEqual([]);
      pending.resolve();
      await sending;
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('canceled session creation cannot replace or be reused by a later request', async () => {
    const oldSession = Promise.withResolvers<CopilotChatHistoryFragment>();
    const newSession = Promise.withResolvers<CopilotChatHistoryFragment>();
    const replacementSession =
      Promise.withResolvers<CopilotChatHistoryFragment>();
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockReturnValueOnce(oldSession.promise)
        .mockReturnValueOnce(newSession.promise)
        .mockReturnValueOnce(replacementSession.promise),
    });
    const runtime = createRuntime(request);
    const first = runtime.dispatch({ type: 'send', input: 'old question' });
    await runtime.dispatch({
      type: 'setScope',
      scope: { ...docScope, docId: 'other-doc' },
    });
    const second = runtime.dispatch({ type: 'send', input: 'new question' });
    oldSession.resolve(session({ sessionId: 'old-session' }));
    await first;
    await runtime.dispatch({ type: 'stop' });
    const third = runtime.dispatch({
      type: 'send',
      input: 'replacement question',
    });
    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(3);
    const calls = vi.mocked(request.createSessionWithHistory).mock.calls;
    expect(calls[0][1]?.aborted).toBe(true);
    expect(calls[1][1]?.aborted).toBe(true);
    expect(calls[2][1]?.aborted).toBe(false);
    const snapshot = runtime.getSnapshot();
    newSession.resolve(
      session({ sessionId: 'canceled-session', docId: 'other-doc' })
    );
    await second;
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(request.executeAction).not.toHaveBeenCalled();
    replacementSession.resolve(
      session({ sessionId: 'new-session', docId: 'other-doc' })
    );
    await third;
    expect(runtime.getSnapshot().activeSessionId).toBe('new-session');
    expect(request.executeAction).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  test.each(['pinned list', 'document list', 'session history'] as const)(
    'cancels every initial %s transport on disposal, replacement, scope change and Stop',
    async stage => {
      for (const reason of ['dispose', 'replace', 'scope', 'stop'] as const) {
        const pending = Promise.withResolvers<
          CopilotChatHistoryFragment[] | CopilotChatHistoryFragment
        >();
        const request = createRequest({
          getSessions:
            stage === 'pinned list'
              ? vi
                  .fn()
                  .mockReturnValueOnce(pending.promise)
                  .mockResolvedValue([])
              : vi
                  .fn()
                  .mockResolvedValueOnce([])
                  .mockImplementationOnce(() =>
                    stage === 'document list' ? pending.promise : [session()]
                  )
                  .mockResolvedValue([]),
          getSession: vi
            .fn()
            .mockReturnValueOnce(pending.promise)
            .mockResolvedValue(null),
        });
        const runtime = createRuntime(request);
        const completion = runtime.dispatch({ type: 'initialize' });
        let signal: AbortSignal | undefined;
        await waitUntil(() => {
          signal =
            stage === 'session history'
              ? vi.mocked(request.getSession).mock.calls[0]?.[2]
              : vi.mocked(request.getSessions).mock.calls[
                  stage === 'pinned list' ? 0 : 1
                ]?.[3];
          expect(signal?.aborted).toBe(false);
        });
        if (reason === 'dispose') runtime.dispose();
        else if (reason === 'replace')
          await runtime.dispatch({ type: 'initialize' });
        else if (reason === 'scope')
          await runtime.dispatch({
            type: 'setScope',
            scope: { ...docScope, docId: 'other-doc' },
          });
        else await runtime.dispatch({ type: 'stop' });
        expect(signal?.aborted).toBe(true);
        if (reason === 'stop')
          expect(runtime.getSnapshot().readiness).toBe('ready');
        const snapshot = runtime.getSnapshot();
        const sessionCalls = vi.mocked(request.getSession).mock.calls.length;
        const listCalls = vi.mocked(request.getSessions).mock.calls.length;
        pending.resolve(stage === 'session history' ? session() : [session()]);
        await completion;
        expect(runtime.getSnapshot()).toBe(snapshot);
        expect(request.getSession).toHaveBeenCalledTimes(sessionCalls);
        expect(request.getSessions).toHaveBeenCalledTimes(listCalls);
        runtime.dispose();
      }
    }
  );

  test('disposal from an initializing subscriber aborts the already-owned transport', async () => {
    const pending = Promise.withResolvers<[]>();
    const request = createRequest({
      getSessions: vi.fn().mockReturnValueOnce(pending.promise),
    });
    const runtime = createRuntime(request);
    const unsubscribe = runtime.subscribe(() => {
      unsubscribe();
      runtime.dispose();
    });
    const completion = runtime.dispatch({ type: 'initialize' });
    expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(true);
    const snapshot = runtime.getSnapshot();
    pending.resolve([]);
    await completion;
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(request.getSessions).toHaveBeenCalledOnce();
  });

  test('direct initial-session reads are cancelled on disposal without publishing late data', async () => {
    const pending = Promise.withResolvers<CopilotChatHistoryFragment[]>();
    const request = createRequest({
      getSessions: vi.fn().mockReturnValueOnce(pending.promise),
    });
    const runtime = createRuntime(request);
    const completion = runtime.loadInitialSession();
    runtime.dispose();
    expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(true);
    pending.resolve([session()]);
    expect(await completion).toBeNull();
    expect(request.getSession).not.toHaveBeenCalled();
  });

  test('failed initialization leaves a retryable draft rather than permanent loading', async () => {
    const request = createRequest({
      getSessions: vi
        .fn()
        .mockRejectedValueOnce(new Error('Unavailable history'))
        .mockResolvedValue([]),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    expect(runtime.getSnapshot()).toMatchObject({
      readiness: 'ready',
      status: 'error',
      activeSessionId: null,
      messages: [],
    });
    expect(runtime.getSnapshot().error?.message).toBe('Unavailable history');
    await runtime.dispatch({ type: 'initialize' });
    expect(runtime.getSnapshot()).toMatchObject({
      readiness: 'ready',
      status: 'idle',
      error: null,
    });
    runtime.dispose();
  });

  test.each(['dispose', 'replace'] as const)(
    'ignores late initialization failure after %s',
    async reason => {
      const pending = Promise.withResolvers<never>();
      const request = createRequest({
        getSessions: vi
          .fn()
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValue([]),
      });
      const runtime = createRuntime(request);
      const completion = runtime.dispatch({ type: 'initialize' });
      if (reason === 'dispose') runtime.dispose();
      else await runtime.dispatch({ type: 'initialize' });
      const snapshot = runtime.getSnapshot();
      pending.reject(new Error('Old scope failed'));
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      expect(runtime.getSnapshot().error).toBeNull();
      runtime.dispose();
    }
  );

  test('disposal stops stale history publication and follow-up requests', async () => {
    const pending = Promise.withResolvers<[]>();
    const request = createRequest({
      getSessions: vi.fn().mockReturnValue(pending.promise),
    });
    const runtime = createRuntime(request);
    const completion = runtime.dispatch({ type: 'refreshHistory' });
    runtime.dispose();
    const snapshot = runtime.getSnapshot();
    pending.resolve([]);
    await completion;
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(request.getRecentSessions).not.toHaveBeenCalled();
    expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(true);
  });

  test.each(['current', 'recent'] as const)(
    'cancels the %s history transport and ignores late completion',
    async stage => {
      const pending = Promise.withResolvers<[]>();
      const request = createRequest({
        [stage === 'current' ? 'getSessions' : 'getRecentSessions']: vi
          .fn()
          .mockReturnValue(pending.promise),
      });
      const runtime = createRuntime(request);
      const controller = new AbortController();
      const completion = runtime.dispatch({
        type: 'refreshHistory',
        signal: controller.signal,
      });
      const transport =
        stage === 'current' ? request.getSessions : request.getRecentSessions;
      await waitUntil(() => expect(transport).toHaveBeenCalledOnce());
      const transportSignal = vi.mocked(transport).mock.calls[0][3];
      expect(transportSignal?.aborted).toBe(false);
      controller.abort();
      expect(transportSignal?.aborted).toBe(true);
      expect(runtime.getSnapshot().history).toMatchObject({
        loading: false,
        error: null,
      });
      const snapshot = runtime.getSnapshot();
      pending.resolve([]);
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      if (stage === 'current')
        expect(request.getRecentSessions).not.toHaveBeenCalled();
      runtime.dispose();
    }
  );

  test('an already-aborted history refresh makes no requests', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    const snapshot = runtime.getSnapshot();
    await runtime.dispatch({
      type: 'refreshHistory',
      signal: AbortSignal.abort(),
    });
    expect(runtime.getSnapshot()).toBe(snapshot);
    expect(request.getSessions).not.toHaveBeenCalled();
    expect(request.getRecentSessions).not.toHaveBeenCalled();
    runtime.dispose();
  });

  test.each(['refreshHistory', 'initialize'] as const)(
    '%s aborts a previous refresh without overwriting the new history',
    async type => {
      const pending = Promise.withResolvers<[]>();
      const request = createRequest({
        getSessions: vi
          .fn()
          .mockReturnValueOnce(pending.promise)
          .mockResolvedValue([]),
      });
      const runtime = createRuntime(request);
      const completion = runtime.dispatch({ type: 'refreshHistory' });
      await runtime.dispatch({ type });
      expect(vi.mocked(request.getSessions).mock.calls[0][3]?.aborted).toBe(
        true
      );
      const snapshot = runtime.getSnapshot();
      pending.resolve([]);
      await completion;
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('initializes doc scope with a draft tab when no session exists', async () => {
    const runtime = createRuntime();

    await runtime.dispatch({ type: 'initialize' });

    const snapshot = runtime.getSnapshot();
    expect(snapshot.readiness).toBe('ready');
    expect(snapshot.activeSessionId).toBeNull();
    expect(snapshot.tabs).toEqual([
      expect.objectContaining({ kind: 'draft', hasMessages: false }),
    ]);
    expect(snapshot.uiPolicy.showDraftTab).toBe(true);
  });

  test.each(['initialize', 'dispose'] as const)(
    '%s invalidates captured scope and ignores late pin, delete and session creation results',
    async change => {
      const pending = Promise.withResolvers<void>();
      const request = createRequest({
        updateSession: vi.fn().mockReturnValue(pending.promise),
        cleanupSessions: vi.fn().mockReturnValue(pending.promise),
        createSessionWithHistory: vi.fn().mockImplementation(async () => {
          await pending.promise;
          return session({ sessionId: 'late-session' });
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'openSessionObject', session: session() });
      const isScopeCurrent = runtime.captureScope();
      const pinning = runtime.dispatch({ type: 'togglePinActiveSession' });
      const deleting = runtime.dispatch({
        type: 'deleteSession',
        sessionId: 'session-1',
      });
      const creating = runtime.createSession();
      if (change === 'initialize')
        await runtime.dispatch({ type: 'initialize' });
      else runtime.dispose();
      expect(isScopeCurrent()).toBe(false);
      const snapshot = runtime.getSnapshot();
      pending.resolve();
      await Promise.all([pinning, deleting]);
      expect(await creating).toBeUndefined();
      expect(runtime.getSnapshot()).toBe(snapshot);
      runtime.dispose();
    }
  );

  test('deletion removes history rows and cancels refreshes that could restore them', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof session>[]>();
    const request = createRequest({
      getSessions: vi
        .fn()
        .mockResolvedValueOnce([session()])
        .mockReturnValue(pending.promise),
      getRecentSessions: vi.fn().mockResolvedValue([session()]),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'refreshHistory' });
    const refresh = runtime.dispatch({ type: 'refreshHistory' });
    await runtime.dispatch({ type: 'deleteSession', sessionId: 'session-1' });
    const snapshot = runtime.getSnapshot();
    expect(snapshot.history).toMatchObject({
      currentDoc: [],
      recent: [],
      loading: false,
    });
    expect(vi.mocked(request.getSessions).mock.calls[1][3]?.aborted).toBe(true);
    pending.resolve([session()]);
    await refresh;
    expect(runtime.getSnapshot()).toBe(snapshot);
    runtime.dispose();
  });

  test('initializes doc scope with full messages for the latest session', async () => {
    const listedSession = session({ sessionId: 'session-1', messages: [] });
    const fullSession = session({
      sessionId: 'session-1',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'previous chat',
          scopeSnapshot: null,
          attachments: [],
          streamObjects: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const request = createRequest({
      getSessions: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([listedSession]),
      getSession: vi.fn().mockResolvedValue(fullSession),
    });
    const runtime = createRuntime(request);

    await runtime.dispatch({ type: 'initialize' });

    expect(request.getSession).toHaveBeenCalledWith(
      'workspace-1',
      'session-1',
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().messages).toEqual(fullSession.messages);
  });

  test('send tolerates optional editor activation and ignores duplicate sends while transmitting', async () => {
    let release!: () => void;
    const blockedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'done';
      },
    };
    const request = createRequest({
      getActiveEditorContext: vi.fn().mockReturnValue('{"mode":"page"}'),
      executeAction: vi.fn().mockResolvedValue(blockedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const onAccepted = vi.fn(() => runtime.getSnapshot());
    const firstSend = runtime.dispatch({
      type: 'send',
      input: 'hello',
      onAccepted,
    });
    expect(onAccepted).toHaveBeenCalledOnce();
    const acceptedSnapshot = onAccepted.mock.results[0]?.value;
    expect(acceptedSnapshot?.messages[0]?.content).toBe('hello');
    expect(acceptedSnapshot?.status).toBe('loading');
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });
    const rejected = vi.fn();
    await runtime.dispatch({
      type: 'send',
      input: 'again',
      onAccepted: rejected,
    });
    expect(rejected).not.toHaveBeenCalled();
    expect(onAccepted).toHaveBeenCalledOnce();
    release();
    await firstSend;

    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(1);
    expect(request.executeAction).toHaveBeenCalledTimes(1);
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ liveEditorContext: '{"mode":"page"}' })
    );
    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('done');
    expect(runtime.getSnapshot().uiPolicy.canCreateNewSession).toBe(true);

    const activationError = new Error('editor unavailable');
    using consoleWarning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const fallbackRequest = createRequest({
      activateEditor: vi.fn().mockRejectedValue(activationError),
      getActiveEditorContext: vi.fn().mockReturnValue('stale context'),
      executeAction: vi.fn().mockResolvedValue(stream(['fallback'])),
    });
    const fallbackRuntime = createRuntime(fallbackRequest);
    await fallbackRuntime.dispatch({ type: 'initialize' });

    await fallbackRuntime.dispatch({ type: 'send', input: 'hello' });

    expect(consoleWarning).toHaveBeenCalledExactlyOnceWith(
      'AI chat editor connection is unavailable.'
    );
    expect(fallbackRequest.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ liveEditorContext: undefined })
    );
    expect(fallbackRuntime.getSnapshot().messages.at(-1)?.content).toBe(
      'fallback'
    );
    expect(fallbackRuntime.getSnapshot().status).toBe('success');
  });

  test('send completes when the acceptance callback throws', async () => {
    const error = new Error('Draft cleanup failed');
    using consoleWarning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({
      type: 'send',
      input: 'question',
      onAccepted: () => {
        throw error;
      },
    });

    expect(consoleWarning).toHaveBeenCalledExactlyOnceWith(
      'AI chat acceptance callback failed.'
    );
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'success',
      uiPolicy: { canSend: true },
    });
  });

  test('send binds an unbound session to the active doc after success', async () => {
    const unboundSession = session({ docId: null });
    const boundSession = session({ docId: 'doc-1' });
    const request = createRequest({
      getSession: vi.fn().mockResolvedValue(boundSession),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: unboundSession,
    });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.updateSession).toHaveBeenCalledWith(
      {
        sessionId: 'session-1',
        docId: 'doc-1',
      },
      expect.any(AbortSignal)
    );
    expect(request.getSession).toHaveBeenCalledWith(
      'workspace-1',
      'session-1',
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().sessions[0].docId).toBe('doc-1');
  });

  test('new session opens a draft tab and persists on first send', async () => {
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockResolvedValue(session({ sessionId: 'session-2', messages: [] })),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        title: 'One',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'existing chat',
            scopeSnapshot: null,
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'createNewSession' });

    expect(request.createSessionWithHistory).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().messages).toEqual([]);
    expect(runtime.getSnapshot().uiPolicy.showDraftTab).toBe(true);
    expect(runtime.getSnapshot().tabs).toEqual([
      expect.objectContaining({ kind: 'session', sessionId: 'session-1' }),
      expect.objectContaining({ kind: 'draft' }),
    ]);

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.createSessionWithHistory).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().activeSessionId).toBe('session-2');
    expect(runtime.getSnapshot().uiPolicy.showDraftTab).toBe(false);
    expect(runtime.getSnapshot().tabs).toEqual([
      expect.objectContaining({ kind: 'session', sessionId: 'session-1' }),
      expect.objectContaining({ kind: 'session', sessionId: 'session-2' }),
    ]);
  });

  test('toggle pin updates tab and session snapshots', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ pinned: false }),
    });

    await runtime.dispatch({ type: 'togglePinActiveSession' });

    expect(request.updateSession).toHaveBeenCalledWith(
      {
        sessionId: 'session-1',
        pinned: true,
      },
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().tabs[0]).toEqual(
      expect.objectContaining({ pinned: true })
    );
    expect(runtime.getSnapshot().sessions[0]).toEqual(
      expect.objectContaining({ pinned: true })
    );
  });

  test('new session inserts the draft tab after the active tab', async () => {
    const runtime = createRuntime();
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'first chat',
            scopeSnapshot: null,
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-2',
        messages: [
          {
            id: 'message-2',
            role: 'user',
            content: 'second chat',
            scopeSnapshot: null,
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        sessionId: 'session-1',
        messages: [
          {
            id: 'message-1',
            role: 'user',
            content: 'first chat',
            scopeSnapshot: null,
            attachments: [],
            streamObjects: [],
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'createNewSession' });

    expect(runtime.getSnapshot().tabs.map(tab => tab.kind)).toEqual([
      'session',
      'draft',
      'session',
    ]);
    expect(runtime.getSnapshot().tabs.map(tab => tab.id)).toEqual([
      'session-1',
      expect.stringContaining('draft:'),
      'session-2',
    ]);
  });

  test('close active tab falls back to the previous session tab', async () => {
    const runtime = createRuntime(
      createRequest({ getSession: vi.fn().mockResolvedValue(session()) })
    );
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-1', title: 'One' }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', title: 'Two' }),
    });

    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });

    expect(runtime.getSnapshot().activeSessionId).toBe('session-1');
  });

  test('close active tab reloads fallback session messages', async () => {
    const fallbackSession = session({
      sessionId: 'session-1',
      title: 'One',
      messages: [
        {
          id: 'message-1',
          role: 'user',
          content: 'old chat',
          scopeSnapshot: null,
          attachments: [],
          streamObjects: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const request = createRequest({
      getSession: vi.fn().mockResolvedValue(fallbackSession),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-1', title: 'One', messages: [] }),
    });
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', title: 'Two', messages: [] }),
    });

    await runtime.dispatch({ type: 'closeTab', tabId: 'session-2' });

    expect(request.getSession).toHaveBeenCalledWith(
      'workspace-1',
      'session-1',
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().activeSessionId).toBe('session-1');
    expect(runtime.getSnapshot().messages).toEqual(fallbackSession.messages);
  });

  test('refreshHistory keeps current doc sessions separate from recent sessions', async () => {
    const currentDoc = [session({ sessionId: 'doc-session' })];
    const recent = [session({ sessionId: 'recent-session', docId: null })];
    const request = createRequest({
      getSessions: vi.fn().mockResolvedValue(currentDoc),
      getRecentSessions: vi.fn().mockResolvedValue(recent),
    });
    const runtime = createRuntime(request);

    await runtime.dispatch({ type: 'refreshHistory' });

    expect(runtime.getSnapshot().history.currentDoc).toEqual(currentDoc);
    expect(runtime.getSnapshot().history.recent).toEqual(recent);
  });

  test('other-doc session returns a navigation request instead of opening a tab', async () => {
    const runtime = createRuntime();

    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({ sessionId: 'session-2', docId: 'doc-2' }),
    });

    expect(runtime.getSnapshot().navigationRequest).toEqual({
      workspaceId: 'workspace-1',
      docId: 'doc-2',
      sessionId: 'session-2',
      resetTabs: true,
    });
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
  });

  test('stale stream result does not commit after scope switch', async () => {
    let release!: () => void;
    const delayedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(delayedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });

    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    release();
    await send;

    expect(runtime.getSnapshot().scope).toEqual({
      kind: 'doc',
      workspaceId: 'workspace-1',
      docId: 'doc-2',
    });
    expect(runtime.getSnapshot().messages).toEqual([]);
  });

  test('stale session creation does not open after scope switch', async () => {
    let releaseSession!: (value: CopilotChatHistoryFragment) => void;
    const request = createRequest({
      createSessionWithHistory: vi.fn().mockReturnValue(
        new Promise<CopilotChatHistoryFragment>(resolve => {
          releaseSession = resolve;
        })
      ),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    releaseSession(session({ sessionId: 'late-session' }));
    await send;

    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().sessions).toEqual([]);
  });

  test('send failure commits error status without throwing', async () => {
    const error = new Error('network failed');
    const request = createRequest({
      executeAction: vi.fn().mockRejectedValue(error),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error).toBe(error);
    expect(runtime.getSnapshot().messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
      expect.objectContaining({ role: 'assistant', content: '' }),
    ]);
  });

  test('send remains successful when refreshing the assistant message id fails', async () => {
    const error = new Error('history unavailable');
    using consoleWarning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    const request = createRequest();
    (request.histories.ids as ReturnType<typeof vi.fn>).mockRejectedValue(
      error
    );
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().error).toBeNull();
    expect(runtime.getSnapshot().messages.at(-1)).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'hello' })
    );
    expect(consoleWarning).toHaveBeenCalledExactlyOnceWith(
      'AI chat message metadata could not be refreshed.'
    );
  });

  test('stop marks the active assistant response as complete', async () => {
    let release!: () => void;
    const blockedStream = {
      async *[Symbol.asyncIterator]() {
        yield 'partial';
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(blockedStream),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(runtime.getSnapshot().status).toBe('transmitting');
    });

    await runtime.dispatch({ type: 'stop' });
    expect(request.cancelActiveEditorWork).toHaveBeenCalled();
    release();
    await send;

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().messages.at(-1)).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'partial' })
    );
  });

  test.each([
    ['takes the place of one that Stop kept from the server', false],
    ['follows one that the server has', true],
  ])('the next question %s', async (_, isCreated) => {
    const request = createRequest({
      executeAction: vi.fn(async (_action, { input, signal, ...options }) => {
        if (input === 'second')
          return (async function* () {
            yield 'answer';
          })();
        if (isCreated) options.onMessageCreated?.('first-message');
        return await new Promise<never>((_resolve, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason))
        );
      }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const first = runtime.dispatch({ type: 'send', input: 'first' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });
    await runtime.dispatch({ type: 'stop' });
    await first;
    const shown = () =>
      runtime.getSnapshot().messages.map(message => message.content);
    expect(shown()).toEqual(['first', '']);

    await runtime.dispatch({ type: 'send', input: 'second' });
    expect(shown()).toEqual([
      ...(isCreated ? ['first', ''] : []),
      'second',
      'answer',
    ]);
    runtime.dispose();
  });

  test('clearError resets error status', async () => {
    const error = new Error('network failed');
    const runtime = createRuntime(
      createRequest({
        executeAction: vi.fn().mockRejectedValue(error),
      })
    );
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'hello' });

    await runtime.dispatch({ type: 'clearError' });

    expect(runtime.getSnapshot().status).toBe('idle');
    expect(runtime.getSnapshot().error).toBeNull();
  });

  test('retry failure commits error status and keeps the retried assistant placeholder', async () => {
    const error = new SelectedSourcesProcessingError('retry failed');
    const request = createRequest({
      executeAction: vi.fn().mockRejectedValue(error),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: 'assistant-1' });

    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().error).toBe(error);
    expect(runtime.getSnapshot().messages[1]).toEqual(
      expect.objectContaining({ role: 'assistant', content: '' })
    );
  });

  test('stale openSession result does not commit after scope switch', async () => {
    let release!: (value: CopilotChatHistoryFragment) => void;
    const request = createRequest({
      getSession: vi.fn().mockReturnValue(
        new Promise<CopilotChatHistoryFragment>(resolve => {
          release = resolve;
        })
      ),
    });
    const runtime = createRuntime(request);

    const open = runtime.dispatch({
      type: 'openSession',
      sessionId: 'session-2',
    });
    await runtime.dispatch({
      type: 'setScope',
      scope: { kind: 'doc', workspaceId: 'workspace-1', docId: 'doc-2' },
    });
    release(session({ sessionId: 'session-2' }));
    await open;

    expect(runtime.getSnapshot().scope).toEqual({
      kind: 'doc',
      workspaceId: 'workspace-1',
      docId: 'doc-2',
    });
    expect(runtime.getSnapshot().activeSessionId).toBeNull();
  });

  test('retry uses existing session and preserves user messages', async () => {
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
          {
            id: 'assistant-1',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: 'assistant-1' });

    expect(runtime.getSnapshot().messages[0].content).toBe('hello');
    expect(runtime.getSnapshot().messages[1].content).toBe('retry');
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({ retry: true, sessionId: 'session-1' })
    );
  });

  test('retry replaces prior assistant output and refreshes the new message identity', async () => {
    const pending = Promise.withResolvers<AsyncIterable<string>>();
    const request = createRequest({
      executeAction: vi.fn().mockReturnValue(pending.promise),
    });
    vi.mocked(request.histories.ids).mockResolvedValue([
      { messages: [{ id: 'new-assistant' }] },
    ] as never);
    const runtime = createRuntime(request);
    const previous = {
      id: 'old-assistant',
      role: 'assistant' as const,
      content: 'Old content',
      createdAt: new Date().toISOString(),
      scopeSnapshot: null,
      attachments: ['old-assistant-image'],
      streamObjects: [
        {
          type: 'text-delta',
          textDelta: 'Old structured text',
          toolCallId: null,
          toolName: null,
          args: null,
          result: null,
        },
        {
          type: 'tool-result',
          textDelta: null,
          toolCallId: 'old-tool',
          toolName: 'synthetic',
          args: null,
          result: { value: 'Old result' },
        },
      ],
    };
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          { ...previous, id: 'earlier-assistant' },
          { ...previous, id: 'user', role: 'user', content: 'Question' },
          previous,
        ],
      }),
    });
    await runtime.dispatch({ type: 'setComposerText', text: 'Newer draft' });
    const preserved = runtime.getSnapshot().messages.slice(0, -1);
    const retry = runtime.dispatch({ type: 'retry', messageId: previous.id });
    await waitUntil(() => expect(request.executeAction).toHaveBeenCalledOnce());
    const replacement = runtime.getSnapshot().messages.at(-1);
    expect(replacement).toEqual({
      id: '',
      role: 'assistant',
      content: '',
      createdAt: expect.any(String),
    });
    pending.resolve(
      stream([
        JSON.stringify({ type: 'text-delta', textDelta: 'New ' }),
        JSON.stringify({ type: 'text-delta', textDelta: 'answer' }),
      ])
    );
    await retry;
    expect(runtime.getSnapshot().messages.at(-1)).toEqual({
      id: 'new-assistant',
      role: 'assistant',
      content: '',
      streamObjects: [{ type: 'text-delta', textDelta: 'New answer' }],
      createdAt: expect.any(String),
    });
    for (const [index, message] of preserved.entries()) {
      expect(runtime.getSnapshot().messages[index]).toBe(message);
    }
    expect(runtime.getSnapshot().composer.text).toBe('Newer draft');
    expect(runtime.getSnapshot().status).toBe('success');
    runtime.dispose();
  });

  test.each(['failed send', 'successful retry'])(
    'new chat remains available after a %s with visible messages',
    async outcome => {
      let interrupted = false;
      const request = createRequest({
        executeAction: vi.fn(async (_action, options) => {
          options.onMessageCreated?.('saved-user');
          return (async function* () {
            yield JSON.stringify({ type: 'text-delta', textDelta: 'Answer' });
            if (!interrupted) {
              interrupted = true;
              throw new Error('Interrupted response');
            }
          })();
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      expect(runtime.getSnapshot().uiPolicy.canCreateNewSession).toBe(false);
      await runtime.dispatch({ type: 'send', input: 'Question' });
      if (outcome === 'successful retry') {
        await runtime.dispatch({ type: 'retry', messageId: '' });
      }
      expect(runtime.getSnapshot().uiPolicy.canCreateNewSession).toBe(true);
      await runtime.dispatch({ type: 'setComposerText', text: 'Newer draft' });
      await runtime.dispatch({ type: 'createNewSession' });
      expect(runtime.getSnapshot()).toMatchObject({
        activeSessionId: null,
        messages: [],
        status: 'idle',
        composer: { text: 'Newer draft' },
        uiPolicy: { showDraftTab: true, canCreateNewSession: false },
      });
      expect(
        runtime.getSnapshot().tabs.filter(tab => tab.kind === 'draft')
      ).toHaveLength(1);
      expect(request.createSessionWithHistory).toHaveBeenCalledOnce();
      runtime.dispose();
    }
  );

  test.each([true, false])(
    'retry discards interrupted structured output with persisted message %s',
    async persisted => {
      let failed = false;
      const request = createRequest({
        executeAction: vi.fn(async (_action, options) => {
          if (persisted) options.onMessageCreated?.('saved-user');
          return (async function* () {
            yield JSON.stringify({ type: 'text-delta', textDelta: 'Answer' });
            if (!failed) {
              failed = true;
              throw new Error('Interrupted response');
            }
          })();
        }),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      await runtime.dispatch({ type: 'send', input: 'Question' });
      expect(runtime.getSnapshot().status).toBe('error');
      expect(runtime.getSnapshot().messages.at(-1)?.streamObjects).toEqual([
        { type: 'text-delta', textDelta: 'Answer' },
      ]);
      await runtime.dispatch({ type: 'setComposerText', text: 'Newer draft' });
      await runtime.dispatch({ type: 'retry', messageId: '' });
      expect(runtime.getSnapshot().status).toBe('success');
      expect(runtime.getSnapshot().messages.at(-1)?.streamObjects).toEqual([
        { type: 'text-delta', textDelta: 'Answer' },
      ]);
      expect(
        runtime
          .getSnapshot()
          .messages.filter(message => message.role === 'user')
      ).toHaveLength(1);
      expect(runtime.getSnapshot().composer.text).toBe('Newer draft');
      runtime.dispose();
    }
  );

  const interruptedFirst = (message = 'saved-user') => {
    let attempts = 0;
    return vi.fn(async (_action, options) => {
      attempts++;
      if (!options.retry && !options.messageId)
        options.onMessageCreated?.(`${message}-${attempts}`);
      const failing = attempts === 1;
      return (async function* () {
        if (failing) throw new Error('Connection lost');
        yield 'Answer';
      })();
    });
  };

  test.each([
    // Regenerating would answer the previous question and delete its answer.
    ['withdrawn', { input: 'Question' }],
    ['accepted', { retry: true }],
    ['unsupported', { input: 'Question', messageId: 'saved-user-1' }],
  ] as const)(
    'retrying a message whose answer never started follows its %s delivery',
    async (outcome, expected) => {
      const request = createRequest({
        executeAction: interruptedFirst(),
        withdrawMessage: vi.fn().mockResolvedValue(outcome),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      const persisted = vi.fn();
      await runtime.dispatch({
        type: 'send',
        input: 'Question',
        onPersisted: persisted,
      });
      expect(runtime.getSnapshot().status).toBe('error');
      await runtime.dispatch({ type: 'retry', messageId: '' });
      expect(request.withdrawMessage).toHaveBeenCalledExactlyOnceWith(
        { sessionId: 'session-1', messageId: 'saved-user-1' },
        expect.any(AbortSignal)
      );
      const retried = vi.mocked(request.executeAction).mock.calls[1][1];
      expect(retried).toMatchObject(expected);
      expect(!!retried.retry).toBe(outcome === 'accepted');
      expect(retried.messageId).toBe(
        outcome === 'unsupported' ? 'saved-user-1' : undefined
      );
      expect(runtime.getSnapshot().status).toBe('success');
      // The typed draft was already cleared for the first attempt.
      expect(persisted).toHaveBeenCalledOnce();
      runtime.dispose();
    }
  );

  test('an unknown delivery that cannot be checked is not sent again', async () => {
    const request = createRequest({
      executeAction: interruptedFirst(),
      withdrawMessage: vi
        .fn()
        .mockRejectedValueOnce(new Error('Still offline'))
        .mockResolvedValue('withdrawn'),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'Question' });
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(request.executeAction).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot()).toMatchObject({
      status: 'error',
      error: { message: 'Still offline' },
    });
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(request.executeAction).toHaveBeenCalledTimes(2);
    expect(runtime.getSnapshot().status).toBe('success');
    runtime.dispose();
  });

  test('stopping while a delivery is checked sends nothing', async () => {
    const checking = Promise.withResolvers<'withdrawn'>();
    const request = createRequest({
      executeAction: interruptedFirst(),
      withdrawMessage: vi.fn(() => checking.promise),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'Question' });
    const retry = runtime.dispatch({ type: 'retry', messageId: '' });
    await runtime.dispatch({ type: 'stop' });
    checking.resolve('withdrawn');
    await retry;
    expect(request.executeAction).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  test('an answer that started is regenerated without checking its delivery', async () => {
    const request = createRequest({
      withdrawMessage: vi.fn(),
      executeAction: vi.fn(async (_action, options) => {
        if (!options.retry) options.onMessageCreated?.('saved-user');
        const failing = !options.retry;
        return (async function* () {
          yield 'Partial';
          if (failing) throw new Error('Interrupted response');
        })();
      }),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    const delivered = vi.fn();
    await runtime.dispatch({
      type: 'send',
      input: 'Question',
      onDelivered: delivered,
    });
    expect(delivered).toHaveBeenCalledOnce();
    await runtime.dispatch({ type: 'retry', messageId: '' });
    expect(request.withdrawMessage).not.toHaveBeenCalled();
    expect(vi.mocked(request.executeAction).mock.calls[1][1].retry).toBe(true);
    expect(delivered).toHaveBeenCalledOnce();
    runtime.dispose();
  });

  test.each(['reopened session', 'reused session identity'])(
    'new chat keeps exactly one draft after a %s',
    async transition => {
      const request = createRequest({
        executeAction: vi.fn(async () => stream(['Answer'])),
      });
      const runtime = createRuntime(request);
      await runtime.dispatch({ type: 'initialize' });
      await runtime.dispatch({ type: 'send', input: 'First question' });
      await runtime.dispatch({ type: 'createNewSession' });
      if (transition === 'reopened session') {
        await runtime.dispatch({
          type: 'openSessionObject',
          session: session({
            messages: [
              {
                id: 'existing-user',
                role: 'user',
                content: 'Existing question',
                createdAt: new Date().toISOString(),
                attachments: null,
                streamObjects: null,
                scopeSnapshot: null,
              },
            ],
          }),
        });
      } else {
        await runtime.dispatch({ type: 'send', input: 'Second question' });
      }
      await runtime.dispatch({
        type: 'setComposerText',
        text: 'Preserved draft',
      });
      await runtime.dispatch({ type: 'createNewSession' });
      const state = runtime.getSnapshot();
      expect(state.tabs.filter(tab => tab.kind === 'draft')).toHaveLength(1);
      expect(new Set(state.tabs.map(tab => tab.id)).size).toBe(
        state.tabs.length
      );
      expect(state.composer.text).toBe('Preserved draft');
      expect(state.activeSessionId).toBeNull();
      expect(state.uiPolicy.showDraftTab).toBe(true);
      runtime.dispose();
    }
  );

  test('retry remains successful when refreshing the assistant message id fails', async () => {
    const error = new Error('history unavailable');
    using consoleWarning = vi
      .spyOn(console, 'warn')
      .mockImplementation(() => {});
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    (request.histories.ids as ReturnType<typeof vi.fn>).mockRejectedValue(
      error
    );
    const runtime = createRuntime(request);
    await runtime.dispatch({
      type: 'openSessionObject',
      session: session({
        messages: [
          {
            id: 'user-1',
            role: 'user',
            content: 'hello',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
          {
            id: '',
            role: 'assistant',
            content: 'old',
            createdAt: new Date().toISOString(),
            scopeSnapshot: null,
            attachments: null,
            streamObjects: null,
          },
        ],
      }),
    });

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().error).toBeNull();
    expect(runtime.getSnapshot().messages[1]).toEqual(
      expect.objectContaining({ role: 'assistant', content: 'retry' })
    );
    expect(consoleWarning).toHaveBeenCalledExactlyOnceWith(
      'AI chat message metadata could not be refreshed.'
    );
  });

  test('retry reuses failed initial messages when no session was created', async () => {
    const error = new Error('create session failed');
    const request = createRequest({
      createSessionWithHistory: vi
        .fn()
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce(session({ sessionId: 'session-2' })),
      executeAction: vi.fn().mockResolvedValue(stream(['retry'])),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(runtime.getSnapshot().activeSessionId).toBeNull();
    expect(runtime.getSnapshot().status).toBe('error');

    await runtime.dispatch({ type: 'retry', messageId: '' });

    expect(runtime.getSnapshot().activeSessionId).toBe('session-2');
    expect(runtime.getSnapshot().status).toBe('success');
    expect(runtime.getSnapshot().messages).toEqual([
      expect.objectContaining({ role: 'user', content: 'hello' }),
      expect.objectContaining({ role: 'assistant', content: 'retry' }),
    ]);
  });

  test('history refresh does not stale an active stream', async () => {
    let release!: () => void;
    const delayedStream = {
      async *[Symbol.asyncIterator]() {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        yield 'late';
      },
    };
    const request = createRequest({
      executeAction: vi.fn().mockResolvedValue(delayedStream),
      getRecentSessions: vi
        .fn()
        .mockResolvedValue([session({ sessionId: 'recent' })]),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });

    const send = runtime.dispatch({ type: 'send', input: 'hello' });
    await waitUntil(() => {
      expect(request.executeAction).toHaveBeenCalled();
    });
    await runtime.dispatch({ type: 'refreshHistory' });
    release();
    await send;

    expect(runtime.getSnapshot().messages.at(-1)?.content).toBe('late');
    expect(runtime.getSnapshot().history.recent[0].sessionId).toBe('recent');
  });

  test('selected sources stay local, synchronize before send, and clear after success', async () => {
    const request = createRequest();
    const runtime = createRuntime(request);
    const file = new File(['attachment'], 'attachment.txt', {
      type: 'text/plain',
    });
    const image = new File(['image'], 'image.png', { type: 'image/png' });
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'doc-1' },
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'doc', docId: 'doc-2' },
    });
    await runtime.dispatch({
      type: 'removeScopeSelector',
      item: { kind: 'doc', docId: 'doc-1' },
    });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: { kind: 'tag', tagId: 'tag-1', docIds: [] },
    });
    await runtime.dispatch({
      type: 'addFocusSelector',
      item: { kind: 'tag', tagId: 'tag-2', docIds: ['doc-3'] },
    });
    await runtime.dispatch({
      type: 'removeFocusSelector',
      item: { kind: 'tag', tagId: 'tag-1', docIds: [] },
    });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'file', file },
    });

    await runtime.dispatch({
      type: 'send',
      input: 'question',
      attachments: [image],
    });

    expect(request.waitForSelectedSources).toHaveBeenCalledTimes(1);
    expect(request.waitForSelectedSources).toHaveBeenCalledWith(
      ['doc-2', 'doc-3'],
      expect.any(AbortSignal)
    );
    expect(request.executeAction).toHaveBeenCalledWith(
      'chat',
      expect.objectContaining({
        scopeSelectors: [{ kind: 'document', id: 'doc-2' }],
        focusSelectors: [{ kind: 'tag', id: 'tag-2' }],
        attachments: [file, image],
      })
    );
    expect(runtime.getSnapshot().composer.scopeSelection.items).toEqual([]);
    expect(runtime.getSnapshot().composer.focus.items).toEqual([
      { kind: 'tag', tagId: 'tag-2', docIds: ['doc-3'] },
    ]);
  });

  test('selected source synchronization failure does not submit a message', async () => {
    const request = createRequest({
      waitForSelectedSources: vi.fn().mockRejectedValue(new Error('offline')),
    });
    const runtime = createRuntime(request);
    await runtime.dispatch({ type: 'initialize' });
    await runtime.dispatch({
      type: 'addScopeSelector',
      item: { kind: 'collection', collectionId: 'collection-1', docIds: [] },
    });

    await runtime.dispatch({ type: 'send', input: 'question' });

    expect(request.executeAction).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().status).toBe('error');
    expect(runtime.getSnapshot().composer.scopeSelection.items).toHaveLength(1);
    expect(runtime.getSnapshot().composer.scopeSelection.error?.message).toBe(
      'offline'
    );
  });

  test('fork strategy creates child session from parent without doc tab restrictions', async () => {
    const request = createRequest({
      forkChat: vi.fn().mockResolvedValue('fork-session'),
      getSession: vi.fn().mockResolvedValue(
        session({
          sessionId: 'fork-session',
          docId: 'another-doc',
          parentSessionId: 'parent-session',
        })
      ),
    });
    const runtime = new AIChatRuntime({
      request,
      scope: {
        kind: 'fork',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        parentSessionId: 'parent-session',
        latestMessageId: 'message-1',
      },
      strategy: new ForkAIChatSessionStrategy(),
    });

    await runtime.dispatch({ type: 'send', input: 'hello' });

    expect(request.forkChat).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'parent-session',
        latestMessageId: 'message-1',
      },
      expect.any(AbortSignal)
    );
    expect(runtime.getSnapshot().navigationRequest).toBeNull();
    expect(runtime.getSnapshot().activeSessionId).toBe('fork-session');
  });

  test('playground strategy creates fork sessions from parent scope', async () => {
    const request = createRequest({
      forkChat: vi.fn().mockResolvedValue('playground-fork'),
      getSession: vi.fn().mockResolvedValue(
        session({
          sessionId: 'playground-fork',
          docId: 'doc-1',
          parentSessionId: 'root-session',
        })
      ),
    });
    const runtime = new AIChatRuntime({
      request,
      scope: {
        kind: 'playground',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        parentSessionId: 'root-session',
      },
      strategy: new PlaygroundAIChatSessionStrategy(),
    });

    const forkSession = await runtime.createSession();

    expect(request.forkChat).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        sessionId: 'root-session',
      },
      expect.any(AbortSignal)
    );
    expect(forkSession?.sessionId).toBe('playground-fork');
  });
});
