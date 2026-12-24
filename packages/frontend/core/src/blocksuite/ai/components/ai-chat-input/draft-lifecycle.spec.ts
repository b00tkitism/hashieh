/**
 * @vitest-environment happy-dom
 */
import type * as SharedUtils from '@blocksuite/affine/shared/utils';
import { downloadBlob } from '@blocksuite/affine/shared/utils';
import { signal } from '@preact/signals-core';
import { html } from 'lit';
import { ref } from 'lit/directives/ref.js';
import { BehaviorSubject } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import type { AIDraftState } from '../../../../modules/ai-button/services/ai-draft';
import { AIAppEvents } from '../../provider/ai-app-events';
import { retainPendingChatRequest } from '../../provider/pending-chat-requests';
import { requestSelectedChat } from '../../provider/selected-chat-request';
import { AIChatRuntime, DocAIChatSessionStrategy } from '../../runtime/chat';
import type { AIRequestService } from '../../runtime/request';
import { extractSelectedContent } from '../../utils/extract';
import { AIChatContent } from '../ai-chat-content/ai-chat-content';
import { AIChatInput } from './ai-chat-input';
import {
  pickDraftRecovery,
  reviewDraftRecovery,
} from './draft-recovery-review';

const retainedRequest = vi.hoisted(() => () => ({
  captured: Promise.resolve(),
  saved: Promise.resolve({ id: 'retained', createdAt: 0 }),
}));
vi.mock('../../utils/extract', () => ({ extractSelectedContent: vi.fn() }));
vi.mock('../../provider/pending-chat-requests', () => ({
  retainPendingChatRequest: vi.fn(retainedRequest),
}));
vi.mock('./draft-recovery-review', () => ({
  pickDraftRecovery: vi.fn(),
  reviewDraftRecovery: vi.fn(),
}));
vi.mock('@blocksuite/affine/shared/utils', async importOriginal => ({
  ...(await importOriginal<typeof SharedUtils>()),
  downloadBlob: vi.fn(),
}));
vi.unstubAllGlobals();

class DraftInput extends AIChatInput {
  override render() {
    return html`<textarea @input=${this['_handleInput']}></textarea>`;
  }
}

class DraftMessages extends HTMLElement {
  readonly updateComplete = Promise.resolve(true);
}

class DraftContent extends AIChatContent {
  override render() {
    return html`<draft-lifecycle-messages
      ${ref(this['chatMessagesRef'])}
    ></draft-lifecycle-messages>`;
  }
}

class NestedDraftContent extends AIChatContent {
  override render() {
    return html`<draft-lifecycle-input
      .host=${this.host}
      .workspaceId=${this.workspaceId}
      .docId=${this.docId}
      .runtime=${this.runtime}
      .serverService=${this.serverService}
      .aiDraftService=${this.aiDraftService}
      .aiModelService=${this.aiModelService}
      .subscriptionService=${this.subscriptionService}
      .chatContextValue=${this.chatContextValue}
      .updateContext=${this['updateContext']}
      .updateImages=${this['updateImages']}
      .captureSendContext=${this['captureSendContext']}
    ></draft-lifecycle-input>`;
  }
}

customElements.define('draft-lifecycle-input', DraftInput);
customElements.define('draft-lifecycle-content', DraftContent);
customElements.define('draft-lifecycle-messages', DraftMessages);
customElements.define('draft-lifecycle-nested', NestedDraftContent);

const runtimes = new Set<AIChatRuntime>();
const saved: AIDraftState = {
  input: 'saved input',
  quote: 'saved quote',
  markdown: 'saved markdown',
  images: [new File(['saved'], 'saved.png', { type: 'image/png' })],
};

async function setup(
  kind: 'input' | 'content' | 'nested',
  beforeConnect?: (element: DraftInput | AIChatContent) => void
) {
  const pending = Promise.withResolvers<AIDraftState>();
  const element =
    kind === 'input'
      ? new DraftInput()
      : kind === 'nested'
        ? new NestedDraftContent()
        : new DraftContent();
  const account = new BehaviorSubject({ id: 'account-a' });
  const service = {
    signal: new AbortController().signal,
    isCurrent: () => true,
    ready: signal(true),
    issue: signal(undefined),
    hasLegacyDraft: () => false,
    getDraft: vi.fn(() => pending.promise),
    setDraft: vi.fn().mockResolvedValue(undefined),
    pending: {
      list: vi.fn().mockResolvedValue([]),
      retained: vi.fn(() => []),
      watch: vi.fn(() => () => {}),
    },
  };
  element.aiDraftService = service as unknown as AIChatInput['aiDraftService'];
  element.serverService = {
    server: { account$: account },
  } as unknown as AIChatInput['serverService'];
  element.subscriptionService = {
    subscription: { revalidate: vi.fn() },
  } as unknown as AIChatInput['subscriptionService'];
  element.workspaceId = 'workspace-a';
  element.docId = 'doc-a';
  element.host = {} as AIChatInput['host'];
  element.runtime = new AIChatRuntime({
    scope: { kind: 'doc', workspaceId: 'workspace-a', docId: 'doc-a' },
    request: { cancelActiveEditorWork: vi.fn() } as unknown as AIRequestService,
    strategy: new DocAIChatSessionStrategy(),
  });
  runtimes.add(element.runtime);
  element.aiModelService = {
    setScope: vi.fn(),
  } as unknown as AIChatInput['aiModelService'];
  beforeConnect?.(element);
  document.body.append(element);
  await element.updateComplete;
  return { element, pending, service, account };
}

afterEach(() => {
  document.body.replaceChildren();
  for (const runtime of runtimes) runtime.dispose();
  runtimes.clear();
  AIAppEvents.requestOpenWithChat.next(null);
  AIAppEvents.requestSendWithChat.next(null);
  vi.restoreAllMocks();
  vi.mocked(extractSelectedContent).mockReset();
  vi.mocked(downloadBlob).mockReset();
  vi.mocked(pickDraftRecovery).mockReset();
  vi.mocked(reviewDraftRecovery).mockReset();
  vi.mocked(retainPendingChatRequest)
    .mockReset()
    .mockImplementation(retainedRequest);
});

const selectedDraftContext = () => ({
  snapshot: '{"blocks":["saved"]}',
  combinedElementsMarkdown: 'saved elements',
  html: '<div>saved HTML</div>',
  docs: ['saved-document'],
  attachments: [{ sourceId: 'saved-source', name: 'saved.pdf' }],
});

test('content restores and persists every selected context field without rewriting restoration', async () => {
  const { element, pending, service } = await setup('content');
  const content = element as DraftContent;
  pending.resolve({ ...saved, ...selectedDraftContext() });
  await vi.waitFor(() =>
    expect(content.chatContextValue).toMatchObject(selectedDraftContext())
  );
  expect(service.setDraft).not.toHaveBeenCalled();
  content['updateContext']({ docs: ['new-document'], html: '<div>new</div>' });
  expect(service.setDraft).toHaveBeenCalledExactlyOnceWith({
    docs: ['new-document'],
    html: '<div>new</div>',
  });
  content['restoreDraftContext'](saved);
  expect(content.chatContextValue).toMatchObject({
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
    docs: [],
    attachments: [],
  });
});

test('current export captures all visible context before awaiting confirmation', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await vi.waitFor(() => expect(input.textarea.value).toBe(saved.input));
  input.chatContextValue = {
    ...new DraftContent().chatContextValue,
    ...selectedDraftContext(),
  };
  const confirmation = Promise.withResolvers<boolean>();
  input.notificationService = {
    confirm: vi.fn(() => confirmation.promise),
    toast: vi.fn(),
  } as unknown as AIChatInput['notificationService'];
  const exportDraft = vi.fn().mockResolvedValue(new Blob(['exported']));
  Object.assign(service, { exportDraft });
  const exporting = input['handleDraftAction']('export-current');
  input.chatContextValue.docs.push('later-document');
  input.chatContextValue.attachments[0].name = 'later-name';
  confirmation.resolve(true);
  await exporting;
  expect(exportDraft).toHaveBeenCalledWith(
    expect.objectContaining(selectedDraftContext()),
    expect.anything()
  );
});

test('a queued open survives parent connection and is added below the stored draft', async () => {
  const { element, pending } = await setup('nested', content => {
    AIAppEvents.requestOpenWithChat.next({
      host: content.host!,
      input: 'queued prompt',
      context: { quote: 'queued quote' },
      fromAnswer: true,
    });
  });
  const input = element.querySelector<DraftInput>('draft-lifecycle-input')!;
  await input.updateComplete;
  pending.resolve(saved);
  await pending.promise;
  await vi.waitFor(() =>
    expect(input.textarea.value).toBe('saved input\n\nqueued prompt')
  );
  expect(element.chatContextValue.quote).toBe('queued quote');
  expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
});

test('what a plugin hands over is added to the stored draft and is not sent', async () => {
  const added = { quote: 'from a plugin', markdown: 'from a plugin' };
  const { element, pending } = await setup('nested', content => {
    AIAppEvents.requestOpenWithChat.next({
      host: content.host!,
      input: 'plugin prompt',
      context: added,
      addToDraft: true,
    });
  });
  const request = AIAppEvents.requestSendWithChat;
  const input = element.querySelector<DraftInput>('draft-lifecycle-input')!;
  const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
  await input.updateComplete;
  pending.resolve({ ...saved, ...selectedDraftContext() });
  await vi.waitFor(() =>
    expect(input.textarea.value).toBe('saved input\n\nplugin prompt')
  );
  const merged = {
    ...selectedDraftContext(),
    quote: 'saved quote\n\nfrom a plugin',
    markdown: 'saved markdown\n\nfrom a plugin',
    images: saved.images,
  };
  await vi.waitFor(() =>
    expect(element.chatContextValue).toMatchObject(merged)
  );

  // Without a prompt, what the user has typed stays as it is.
  AIAppEvents.requestOpenWithChat.next({
    host: element.host!,
    context: added,
    addToDraft: true,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(input.textarea.value).toBe('saved input\n\nplugin prompt');
  expect(element.chatContextValue).toMatchObject(merged);
  expect(send).not.toHaveBeenCalled();
  expect(request.value).toBeNull();
});

test('a request without a prompt is received once a chat has it', async () => {
  const { element, pending } = await setup('nested');
  pending.resolve(saved);
  await element.updateComplete;
  const channel = AIAppEvents.requestOpenWithChat;
  const published = channel.publish({
    host: element.host!,
    context: {},
    addToDraft: true,
  });
  expect(await channel.received(published!)).toBe(true);
});

test('an unrelated mounted content view cannot consume a target open request', async () => {
  await setup('content');
  const { element, pending } = await setup('nested', content => {
    AIAppEvents.requestOpenWithChat.next({
      host: content.host!,
      input: 'target prompt',
      context: { quote: 'target quote' },
      fromAnswer: true,
    });
  });
  const input = element.querySelector<DraftInput>('draft-lifecycle-input')!;
  await input.updateComplete;
  pending.resolve(saved);
  await vi.waitFor(() =>
    expect(input.textarea.value).toBe('saved input\n\ntarget prompt')
  );
  expect(element.chatContextValue.quote).toBe('target quote');
});

test('an unrelated mounted input cannot consume a target send request', async () => {
  await setup('input');
  const { element, pending } = await setup('input', input => {
    vi.spyOn(input as DraftInput, 'send').mockResolvedValue(undefined);
    AIAppEvents.requestSendWithChat.next({
      host: input.host!,
      input: 'target send',
    });
  });
  pending.resolve(saved);
  await vi.waitFor(() =>
    expect(retainPendingChatRequest).toHaveBeenCalledWith(
      expect.objectContaining({ input: 'target send', host: element.host })
    )
  );
  expect((element as DraftInput).send).not.toHaveBeenCalled();
  expect(AIAppEvents.requestSendWithChat.value).toBeNull();
});

test('provided open context does not require the from-answer flag', async () => {
  const { element, pending } = await setup('content');
  pending.resolve({ ...saved, quote: '', images: [] });
  await pending.promise;
  vi.mocked(extractSelectedContent).mockResolvedValue({
    quote: 'wrong live selection',
  });
  AIAppEvents.requestOpenWithChat.next({
    host: element.host!,
    context: { quote: 'explicit context' },
  });
  await element.updateComplete;
  expect(element.chatContextValue.quote).toBe('explicit context');
  expect(extractSelectedContent).not.toHaveBeenCalled();
});

test('a newer open request does not automatically send a retained request', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
  service.ready.value = false;
  AIAppEvents.requestSendWithChat.next({
    host: input.host!,
    input: 'obsolete send',
  });
  await vi.waitFor(() => expect(retainPendingChatRequest).toHaveBeenCalled());
  AIAppEvents.requestOpenWithChat.next({
    host: input.host!,
    input: 'new prompt',
  });
  pending.resolve(saved);
  await vi.waitFor(() =>
    expect(input.textarea.value).toBe('saved input\n\nnew prompt')
  );
  expect(send).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(input['deferredChatRequests'].size).toBe(0));
});

test('an explicit empty prefill clears input and a later draft read cannot restore it', async () => {
  const { element, pending } = await setup('input');
  const input = element as DraftInput;
  input.textarea.value = 'old input';
  AIAppEvents.requestOpenWithChat.next({ host: input.host!, input: '' });
  await vi.waitFor(() => expect(input.textarea.value).toBe(''));
  pending.resolve(saved);
  await pending.promise;
  await input.updateComplete;
  expect(input.textarea.value).toBe('');
});

test('a prefill keeps text that was typed before and after it was requested', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await vi.waitFor(() => expect(input.textarea.value).toBe(saved.input));
  AIAppEvents.requestOpenWithChat.next({
    host: input.host!,
    input: 'question about the selection',
  });
  input.textarea.value = 'new typing';
  input.textarea.dispatchEvent(new Event('input'));
  await vi.waitFor(() => expect(input['deferredChatRequests'].size).toBe(0));
  const combined = 'new typing\n\nquestion about the selection';
  expect(input.textarea.value).toBe(combined);
  expect(service.setDraft).toHaveBeenLastCalledWith({ input: combined });
});

test('a prefill waits for the stored draft instead of replacing it', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  AIAppEvents.requestOpenWithChat.next({
    host: input.host!,
    input: 'question',
  });
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(service.setDraft).not.toHaveBeenCalled();
  pending.resolve({ ...saved, input: 'stored\r\ndraft ' });
  await vi.waitFor(() =>
    expect(service.setDraft).toHaveBeenCalledExactlyOnceWith({
      input: 'stored\r\ndraft \n\nquestion',
    })
  );
});

test.each([
  ['an empty composer', '  \n'],
  ['the same question', 'question'],
])('a prefill replaces %s without repeating anything', async (_name, text) => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve({ ...saved, input: text });
  await vi.waitFor(() => expect(input['restoredInput']).toBeDefined());
  AIAppEvents.requestOpenWithChat.next({
    host: input.host!,
    input: 'question',
  });
  await vi.waitFor(() =>
    expect(service.setDraft).toHaveBeenCalledExactlyOnceWith({
      input: 'question',
    })
  );
  expect(input.textarea.value).toBe('question');
});

test('a prefill is still shown when the stored draft cannot be read', async () => {
  const { element, pending } = await setup('input');
  const input = element as DraftInput;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  AIAppEvents.requestOpenWithChat.next({
    host: input.host!,
    input: 'question',
  });
  pending.reject(new Error('storage unavailable'));
  await vi.waitFor(() => expect(input.textarea.value).toBe('question'));
});

test.each([
  'session',
  'session-aba',
  'stop',
  'disconnect',
  'runtime',
  'typing',
  'context',
  'account-aba',
] as const)(
  'selection extraction is cancelled before publication when its destination changes: %s',
  async reason => {
    const { element, pending, account } = await setup('input');
    const input = element as DraftInput;
    pending.resolve(saved);
    await pending.promise;
    if (reason === 'session-aba')
      await input.runtime!.dispatch({
        type: 'openSessionObject',
        session: { sessionId: 'original', messages: [] } as never,
      });
    const observers = account.observers.length;
    const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
    const extraction = Promise.withResolvers<{ quote: string }>();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
    const requesting = requestSelectedChat({
      kind: 'send',
      params: { host: input.host!, input: 'original destination' },
    });
    const signal = vi.mocked(extractSelectedContent).mock.calls[0][1]!;
    if (reason === 'session' || reason === 'session-aba') {
      await input.runtime!.dispatch({
        type: 'openSessionObject',
        session: { sessionId: 'other', messages: [] } as never,
      });
      if (reason === 'session-aba') {
        await input.runtime!.dispatch({
          type: 'openSessionObject',
          session: { sessionId: 'original', messages: [] } as never,
        });
        expect(input.runtime!.getSnapshot().activeSessionId).toBe('original');
      }
    } else if (reason === 'stop')
      await input.runtime!.dispatch({ type: 'stop' });
    else if (reason === 'disconnect') input.remove();
    else if (reason === 'runtime') input.runtime = undefined;
    else if (reason === 'typing') {
      input.textarea.value = 'new typing';
      input.textarea.dispatchEvent(new Event('input'));
    } else if (reason === 'context')
      input.chatContextValue = { quote: 'new selection', images: [] } as never;
    else {
      account.next({ id: 'account-b' });
      account.next({ id: 'account-a' });
    }
    await input.updateComplete;
    expect(signal.aborted).toBe(true);
    await requesting;
    expect(send).not.toHaveBeenCalled();
    expect(AIAppEvents.requestSendWithChat.value).toBeNull();
    expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
    expect(input['deferredChatRequests'].size).toBe(0);
    expect(account.observers).toHaveLength(observers);
    extraction.reject(new Error('late private extraction error'));
    await Promise.resolve();
  }
);

test('selection preparation captures the destination before old request cleanup can switch it', async () => {
  const { element, pending } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  const channel = AIAppEvents.requestOpenWithChat;
  channel.next({ host: input.host!, context: {} });
  const original = channel.value;
  expect(original).toBeNull();
  const prepare = channel.prepare({ host: input.host! })!;
  prepare.signal.addEventListener('abort', () => {
    input.runtime!.dispatch({ type: 'stop' }).catch(() => {});
  });
  await requestSelectedChat({
    kind: 'send',
    params: { host: input.host!, input: 'old destination' },
  });
  expect(extractSelectedContent).not.toHaveBeenCalled();
  expect(AIAppEvents.requestSendWithChat.value).toBeNull();
});

test('an unrelated chat destination cannot cancel selection preparation', async () => {
  const target = await setup('input');
  const unrelated = await setup('input');
  const input = target.element as DraftInput;
  target.pending.resolve(saved);
  unrelated.pending.resolve(saved);
  await target.pending.promise;
  await unrelated.pending.promise;
  const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
  const extraction = Promise.withResolvers<{ quote: string }>();
  vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
  input.updateContext = vi.fn();
  const requesting = requestSelectedChat({
    kind: 'send',
    params: { host: input.host!, input: 'correct destination' },
  });
  await unrelated.element.runtime!.dispatch({ type: 'stop' });
  unrelated.element.remove();
  target.account.next({ id: 'account-a' });
  await input.runtime!.dispatch({ type: 'setReasoning', reasoning: true });
  extraction.resolve({ quote: 'original selection' });
  await requesting;
  await vi.waitFor(() =>
    expect(retainPendingChatRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        input: 'correct destination',
        context: { quote: 'original selection' },
      })
    )
  );
  expect(send).not.toHaveBeenCalled();
  expect(input.updateContext).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(input['deferredChatRequests'].size).toBe(0));
});

test.each(['mount', 'rebind'] as const)(
  'a destination that first matches after selection extraction begins cannot receive its old request: %s',
  async reason => {
    const host = {} as NonNullable<AIChatInput['host']>;
    const existing = reason === 'rebind' ? await setup('input') : undefined;
    const extraction = Promise.withResolvers<{ quote: string }>();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
    const requesting = requestSelectedChat({
      kind: 'open',
      params: { host, input: 'belongs to the earlier destination' },
    });
    const signal = vi.mocked(extractSelectedContent).mock.calls[0][1]!;
    const target =
      existing ??
      (await setup('input', element => {
        element.host = host;
      }));
    const input = target.element as DraftInput;
    if (existing) input.host = host;
    await input.updateComplete;
    expect(signal.aborted).toBe(true);
    await requesting;
    target.pending.resolve(saved);
    await target.pending.promise;
    await input.updateComplete;
    expect(input.textarea.value).not.toBe('belongs to the earlier destination');
    expect(AIAppEvents.requestOpenWithChat.value).toBeNull();
    extraction.reject(new Error('late private extraction error'));
    await Promise.resolve();
  }
);

test.each(['before-render', 'metadata'] as const)(
  'selection preparation uses authoritative parent context without cancelling on %s updates',
  async phase => {
    const { element, pending } = await setup('nested');
    pending.resolve(saved);
    await pending.promise;
    await element.updateComplete;
    const input = element.querySelector<DraftInput>('draft-lifecycle-input')!;
    await input.updateComplete;
    const extraction = Promise.withResolvers<{ quote: string }>();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
    if (phase === 'before-render')
      (element as AIChatContent)['updateContext']({ quote: 'prior selection' });
    const requesting = requestSelectedChat({
      kind: 'open',
      params: { host: input.host!, input: 'current selection request' },
    });
    if (phase === 'metadata')
      (element as AIChatContent)['updateContext']({ status: 'loading' });
    await element.updateComplete;
    await input.updateComplete;
    expect(vi.mocked(extractSelectedContent).mock.calls[0][1]!.aborted).toBe(
      false
    );
    extraction.resolve({ quote: 'captured selection' });
    await requesting;
    await vi.waitFor(() =>
      expect(input.textarea.value).toBe(
        'saved input\n\ncurrent selection request'
      )
    );
    expect(element.chatContextValue.quote).toBe('captured selection');
    await vi.waitFor(() => expect(input['deferredChatRequests'].size).toBe(0));
  }
);

test.each(['cancel', 'typing', 'owner', 'disconnect', 'approve'] as const)(
  'import applies only the still-current reviewed draft: %s',
  async decision => {
    const { element, pending, service } = await setup('input');
    const input = element as DraftInput;
    pending.resolve(saved);
    await pending.promise;
    const reviewed = Promise.withResolvers<boolean>();
    const review = {
      before: { input: saved.input, quote: '', markdown: '', images: [] },
      after: { input: 'imported', quote: '', markdown: '', images: [] },
    };
    const prepareRecovery = vi.fn().mockResolvedValue(review);
    const applyRecovery = vi
      .fn()
      .mockResolvedValue({ ...saved, input: 'imported', missingImages: [] });
    Object.assign(service, { prepareRecovery, applyRecovery });
    input.onDraftRestored = vi.fn();
    vi.mocked(pickDraftRecovery).mockResolvedValue(
      new File(['{}'], 'draft.json')
    );
    vi.mocked(reviewDraftRecovery).mockReturnValue(reviewed.promise);
    const importing = input['handleDraftAction']('import');
    await vi.waitFor(() => expect(reviewDraftRecovery).toHaveBeenCalledOnce());
    expect(applyRecovery).not.toHaveBeenCalled();
    if (decision === 'typing') {
      input.textarea.value = 'new text';
      input.textarea.dispatchEvent(new Event('input'));
    } else if (decision === 'owner') {
      input.aiDraftService = undefined;
      await input.updateComplete;
    } else if (decision === 'disconnect') input.remove();
    reviewed.resolve(decision !== 'cancel');
    await importing;
    if (decision === 'approve') {
      expect(applyRecovery).toHaveBeenCalledOnce();
      expect(input.textarea.value).toBe('imported');
      expect(input.onDraftRestored).toHaveBeenCalledOnce();
    } else {
      expect(applyRecovery).not.toHaveBeenCalled();
      expect(input.onDraftRestored).not.toHaveBeenCalled();
    }
  }
);

test('typing during import application aborts its transaction signal and ignores a late result', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  const applying = Promise.withResolvers<typeof saved>();
  const review = {
    before: { input: '', quote: '', markdown: '', images: [] },
    after: { input: 'imported', quote: '', markdown: '', images: [] },
  };
  const applyRecovery = vi.fn(() => applying.promise);
  Object.assign(service, {
    prepareRecovery: vi.fn().mockResolvedValue(review),
    applyRecovery,
  });
  vi.mocked(pickDraftRecovery).mockResolvedValue(
    new File(['{}'], 'draft.json')
  );
  vi.mocked(reviewDraftRecovery).mockResolvedValue(true);
  const importing = input['handleDraftAction']('import');
  await vi.waitFor(() => expect(applyRecovery).toHaveBeenCalledOnce());
  input.textarea.value = 'newer typing';
  input.textarea.dispatchEvent(new Event('input'));
  expect(
    (
      applyRecovery.mock.calls[0] as unknown as [
        unknown,
        { signal: AbortSignal },
      ]
    )[1].signal.aborted
  ).toBe(true);
  applying.resolve(saved);
  await importing;
  expect(input.textarea.value).toBe('newer typing');
});

test('import review includes current unsaved input rather than only the persisted draft', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await vi.waitFor(() => expect(input.textarea.value).toBe(saved.input));
  input.textarea.value = 'unsaved visible text';
  const review = {
    before: { input: saved.input, quote: '', markdown: '', images: [] },
    after: { input: 'recovered', quote: '', markdown: '', images: [] },
  };
  Object.assign(service, {
    prepareRecovery: vi.fn().mockResolvedValue(review),
  });
  vi.mocked(pickDraftRecovery).mockResolvedValue(
    new File(['{}'], 'draft.json')
  );
  vi.mocked(reviewDraftRecovery).mockResolvedValue(false);
  await input['handleDraftAction']('import');
  expect(reviewDraftRecovery).toHaveBeenCalledWith(
    review,
    expect.any(String),
    expect.any(AbortSignal),
    expect.objectContaining({ input: 'unsaved visible text' }),
    expect.any(Function)
  );
  expect(input.textarea.value).toBe('unsaved visible text');
});

test('cancelling a blocked reload releases the action and ignores a late read failure', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await vi.waitFor(() => expect(input.textarea.value).toBe(saved.input));
  const reading = Promise.withResolvers<typeof saved>();
  service.getDraft.mockReturnValueOnce(reading.promise);
  input.notificationService = {
    confirm: vi.fn().mockResolvedValue(true),
  } as never;
  const reloading = input['handleDraftAction']('reload');
  await vi.waitFor(() => expect(service.getDraft).toHaveBeenCalledTimes(2));
  input['cancelDraftAction']();
  await reloading;
  expect(input['draftActionPending']).toBe(false);
  expect(input.textarea.value).toBe(saved.input);
  reading.reject(new Error('Late read failure'));
  await Promise.resolve();
});

test('export snapshots the visible draft and rejects a programmatic text change before confirmation', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  const confirmation = Promise.withResolvers<boolean>();
  input.notificationService = {
    confirm: vi.fn(() => confirmation.promise),
    toast: vi.fn(),
  } as unknown as AIChatInput['notificationService'];
  const exportDraft = vi.fn();
  Object.assign(service, { exportDraft });
  const exporting = input['handleDraftAction']('export-current');
  input.textarea.value = 'different value';
  confirmation.resolve(true);
  await exporting;
  expect(exportDraft).not.toHaveBeenCalled();
  expect(downloadBlob).not.toHaveBeenCalled();
});

test('recovery cannot start an import while attachments are being prepared for sending', async () => {
  const { element, pending } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  input['isPreparing'] = true;
  await input['handleDraftAction']('import');
  expect(pickDraftRecovery).not.toHaveBeenCalled();
});

test.each(['input', 'content'] as const)(
  'owner replacement clears the %s view and restores only the new owner',
  async kind => {
    const { element, pending, service } = await setup(kind);
    const current = Promise.withResolvers<AIDraftState>();
    element.aiDraftService = {
      ...service,
      getDraft: () => current.promise,
    } as unknown as AIChatInput['aiDraftService'];
    await element.updateComplete;
    current.resolve({
      ...saved,
      input: 'other input',
      quote: 'other quote',
      images: [],
    });
    await current.promise;
    await element.updateComplete;
    pending.resolve(saved);
    await pending.promise;
    await element.updateComplete;
    if (element instanceof DraftInput)
      expect(element.textarea.value).toBe('other input');
    else expect(element.chatContextValue.quote).toBe('other quote');
    expect(service.setDraft).not.toHaveBeenCalled();
  }
);

test('revoked draft handles cannot update context or send before React replaces the view', async () => {
  const { element, service, pending } = await setup('content');
  pending.resolve(saved);
  await pending.promise;
  service.isCurrent = () => false;
  (element as DraftContent)['updateContext']({ quote: 'obsolete update' });
  expect(service.setDraft).not.toHaveBeenCalled();
  const input = await setup('input');
  input.pending.resolve(saved);
  await input.pending.promise;
  input.service.isCurrent = () => false;
  const prepare = vi.spyOn(input.element.runtime!, 'prepareSend');
  await (input.element as DraftInput).send('obsolete prompt');
  expect(prepare).not.toHaveBeenCalled();
});

test.each([
  'account',
  'draft',
  'host',
  'workspace',
  'document',
  'server',
  'runtime',
  'disconnect',
  'reconnect',
] as const)(
  'parent capture cannot consume context after %s changes before child render',
  async reason => {
    const { element, pending, service, account } = await setup('content');
    const content = element as DraftContent;
    pending.resolve(saved);
    await vi.waitFor(() =>
      expect(content.chatContextValue.quote).toBe(saved.quote)
    );
    const captured = content['captureSendContext']()!;
    if (reason === 'account') account.next({ id: 'account-b' });
    else if (reason === 'draft') content.aiDraftService = undefined;
    else if (reason === 'host') content.host = {} as AIChatContent['host'];
    else if (reason === 'workspace') content.workspaceId = 'workspace-b';
    else if (reason === 'document') content.docId = 'doc-b';
    else if (reason === 'server')
      content.serverService = {
        server: { account$: account },
      } as unknown as AIChatContent['serverService'];
    else if (reason === 'runtime') content.runtime!.dispose();
    else {
      content.remove();
      if (reason === 'reconnect') document.body.append(content);
    }
    const current = content.chatContextValue;
    expect(captured.isCurrent()).toBe(false);
    expect(captured.consume()).toBe(false);
    expect(content.chatContextValue).toBe(current);
    expect(service.setDraft).not.toHaveBeenCalled();
  }
);

test.each(['before', 'during', 'current'] as const)(
  'sending respects composer context ownership: %s preparation',
  async phase => {
    const { element, pending } = await setup('input');
    const input = element as DraftInput;
    pending.resolve(saved);
    await pending.promise;
    let current = phase !== 'before';
    input.isContextCurrent = () => current;
    input.chatContextValue = new DraftContent().chatContextValue;
    input.captureSendContext = () => ({
      value: new DraftContent().chatContextValue,
      isCurrent: () => current,
      isUnchanged: () => current,
      holds: () => current,
      consume: vi.fn(() => current),
    });
    input.chips = [];
    input.reasoningConfig = { enabled: signal(false), setEnabled: vi.fn() };
    input.aiToolsConfigService = {
      config: signal({}),
    } as unknown as AIChatInput['aiToolsConfigService'];
    input.aiModelService = {
      setScope: vi.fn(),
      modelId: signal(undefined),
    } as unknown as AIChatInput['aiModelService'];
    const submit = vi.fn().mockResolvedValue(undefined);
    const prepare = vi
      .spyOn(input.runtime!, 'prepareSend')
      .mockReturnValue(submit);
    const sending = input.send('prompt');
    if (phase === 'during') current = false;
    await sending;
    if (phase === 'current') {
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'send', input: 'prompt' })
      );
      expect(submit).toHaveBeenCalledOnce();
    } else expect(submit).not.toHaveBeenCalled();
    if (phase === 'before') expect(prepare).not.toHaveBeenCalled();
  }
);

test.each(['account', 'disconnect', 'replace', 'document', 'runtime'] as const)(
  'a deferred send cannot transfer old input across %s replacement',
  async reason => {
    const { element, pending, service } = await setup('input');
    const input = element as DraftInput;
    pending.resolve(saved);
    await pending.promise;
    const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
    AIAppEvents.requestSendWithChat.next({
      host: input.host!,
      input: 'old owner input',
    });
    if (reason === 'account') service.isCurrent = () => false;
    else if (reason === 'disconnect') input.remove();
    else if (reason === 'replace') input.aiDraftService = undefined;
    else if (reason === 'document') input.docId = 'doc-b';
    else input.runtime!.dispose();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(send).not.toHaveBeenCalled();
    expect(input['deferredChatRequests'].size).toBe(0);
  }
);

test('an invalid owner cannot consume an unpersisted send event or send it later', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
  service.isCurrent = () => false;
  AIAppEvents.requestSendWithChat.next({
    host: input.host!,
    input: 'rejected input',
  });
  expect(AIAppEvents.requestSendWithChat.value?.input).toBe('rejected input');
  service.isCurrent = () => true;
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(send).not.toHaveBeenCalled();
});

test('external requests are retained independently of draft readiness without automatic sending', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  service.ready.value = false;
  const send = vi.spyOn(input, 'send').mockResolvedValue(undefined);
  AIAppEvents.requestSendWithChat.next({
    host: input.host!,
    input: 'requested input',
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(send).not.toHaveBeenCalled();
  service.ready.value = true;
  pending.resolve(saved);
  await vi.waitFor(() =>
    expect(retainPendingChatRequest).toHaveBeenCalledWith(
      expect.objectContaining({ input: 'requested input' })
    )
  );
  expect(send).not.toHaveBeenCalled();
});

test.each(['cancel', 'account', 'disconnect', 'replace', 'accept'] as const)(
  'legacy export requires current explicit confirmation: %s',
  async decision => {
    const { element, pending, service } = await setup('input');
    const input = element as DraftInput;
    pending.resolve(saved);
    await pending.promise;
    const confirm = Promise.withResolvers<boolean>();
    input.notificationService = {
      confirm: vi.fn(() => confirm.promise),
      toast: vi.fn(),
    } as unknown as AIChatInput['notificationService'];
    const blob = new Blob(['{"owner":null}'], { type: 'application/json' });
    const exportLegacyDraft = vi.fn().mockResolvedValue(blob);
    Object.assign(service, { exportLegacyDraft });
    const exporting = input['handleDraftAction']('export');
    expect(exportLegacyDraft).not.toHaveBeenCalled();
    if (decision === 'account') service.isCurrent = () => false;
    else if (decision === 'disconnect') input.remove();
    else if (decision === 'replace') input.aiDraftService = undefined;
    confirm.resolve(decision !== 'cancel');
    await exporting;
    if (decision === 'accept') {
      expect(exportLegacyDraft).toHaveBeenCalledOnce();
      expect(downloadBlob).toHaveBeenCalledExactlyOnceWith(
        blob,
        'affine-ai-draft-recovery.json'
      );
    } else {
      expect(exportLegacyDraft).not.toHaveBeenCalled();
      expect(downloadBlob).not.toHaveBeenCalled();
    }
  }
);

test('confirmed reload restores text/context without rewriting storage, and later typing revokes it', async () => {
  const { element, pending, service } = await setup('input');
  const input = element as DraftInput;
  pending.resolve(saved);
  await pending.promise;
  input.notificationService = {
    confirm: vi.fn().mockResolvedValue(true),
    toast: vi.fn(),
  } as unknown as AIChatInput['notificationService'];
  input.onDraftRestored = vi.fn();
  await input['handleDraftAction']('reload');
  expect(input.onDraftRestored).toHaveBeenCalledExactlyOnceWith(saved);
  expect(service.setDraft).not.toHaveBeenCalled();
  const reloading = Promise.withResolvers<AIDraftState>();
  service.getDraft.mockReturnValueOnce(reloading.promise);
  const reload = input['handleDraftAction']('reload');
  await Promise.resolve();
  input.textarea.value = 'new edit';
  input.textarea.dispatchEvent(new Event('input'));
  reloading.resolve(saved);
  await reload;
  expect(input.textarea.value).toBe('new edit');
  expect(input.onDraftRestored).toHaveBeenCalledOnce();
});

test.each(['input', 'content'] as const)(
  'restores a current %s draft without rewriting storage',
  async kind => {
    const { element, pending, service } = await setup(kind);
    pending.resolve(saved);
    await vi.waitFor(() => {
      if (element instanceof DraftInput)
        expect(element.textarea.value).toBe(saved.input);
      else expect(element.chatContextValue.quote).toBe(saved.quote);
    });
    expect(service.setDraft).not.toHaveBeenCalled();
  }
);

test.each(['input', 'content'] as const)(
  'a late %s draft cannot overwrite newer edits',
  async kind => {
    const { element, pending } = await setup(kind);
    if (element instanceof DraftInput) {
      element.textarea.value = 'new typed input';
      element.textarea.dispatchEvent(new Event('input'));
    } else {
      element['updateContext']({ quote: 'new selected quote', images: [] });
    }
    pending.resolve(saved);
    await pending.promise;
    await element.updateComplete;
    if (element instanceof DraftInput)
      expect(element.textarea.value).toBe('new typed input');
    else expect(element.chatContextValue.quote).toBe('new selected quote');
  }
);

test.each(['input', 'content'] as const)(
  'a pending %s restore cannot publish after its owner changes',
  async kind => {
    for (const reason of [
      'disconnect',
      'document',
      'workspace',
      'host',
      'account',
      'dispose',
      'service',
    ] as const) {
      const { element, pending, account } = await setup(kind);
      if (reason === 'disconnect') element.remove();
      else if (reason === 'document') element.docId = 'doc-b';
      else if (reason === 'workspace') element.workspaceId = 'workspace-b';
      else if (reason === 'host') element.host = {} as AIChatInput['host'];
      else if (reason === 'account') account.next({ id: 'account-b' });
      else if (reason === 'dispose') element.runtime!.dispose();
      else element.aiDraftService = undefined;
      pending.resolve(saved);
      await pending.promise;
      await element.updateComplete;
      if (element instanceof DraftInput)
        expect(element.textarea.value, reason).toBe('');
      else expect(element.chatContextValue.quote, reason).toBe('');
      element.remove();
    }
  }
);

test('a late selected-content extraction cannot replace a newer selection', async () => {
  const { element, pending, service } = await setup('content');
  const content = element as DraftContent;
  pending.resolve({ ...saved, quote: '', images: [] });
  await pending.promise;
  const extraction = Promise.withResolvers<{ quote: string }>();
  vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
  AIAppEvents.requestOpenWithChat.next({ host: content.host! });
  AIAppEvents.requestOpenWithChat.next({
    host: content.host!,
    fromAnswer: true,
    context: { quote: 'new selection' },
  });
  service.setDraft.mockClear();
  extraction.resolve({ quote: 'obsolete selection' });
  await extraction.promise;
  await content.updateComplete;
  expect(content.chatContextValue.quote).toBe('new selection');
  expect(service.setDraft).not.toHaveBeenCalled();
});

test('selection extraction cannot persist after document replacement or disconnect', async () => {
  for (const reason of ['document', 'disconnect'] as const) {
    const { element, pending, service } = await setup('content');
    const content = element as DraftContent;
    pending.resolve({ ...saved, quote: '', images: [] });
    await pending.promise;
    const extraction = Promise.withResolvers<{ quote: string }>();
    vi.mocked(extractSelectedContent).mockReturnValueOnce(extraction.promise);
    AIAppEvents.requestOpenWithChat.next({ host: content.host! });
    if (reason === 'document') content.docId = 'doc-b';
    else content.remove();
    extraction.resolve({ quote: 'obsolete selection' });
    await extraction.promise;
    await content.updateComplete;
    expect(content.chatContextValue.quote, reason).toBe('');
    expect(service.setDraft).not.toHaveBeenCalled();
    content.remove();
  }
});

test('chat contexts do not share mutable defaults', () => {
  const first = new DraftContent();
  const second = new DraftContent();
  first.chatContextValue.images.push(saved.images[0]);
  first.chatContextValue.docs.push('doc-a');
  expect(second.chatContextValue.images).toEqual([]);
  expect(second.chatContextValue.docs).toEqual([]);
});

test('scroll subscriptions are unique across history changes and released on detach', async () => {
  const { element, pending } = await setup('content');
  const content = element as DraftContent;
  pending.resolve(saved);
  const messages = content.querySelector('draft-lifecycle-messages')!;
  const add = vi.spyOn(messages, 'addEventListener');
  const remove = vi.spyOn(messages, 'removeEventListener');
  for (let index = 0; index < 5; index++) {
    content.docId = `doc-${index}`;
    await content.updateComplete;
  }
  expect(add.mock.calls.filter(([name]) => name === 'scrollend')).toHaveLength(
    0
  );
  content.remove();
  expect(
    remove.mock.calls.filter(([name]) => name === 'scrollend')
  ).toHaveLength(1);
});
