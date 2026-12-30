import { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { WorkbenchService } from '@affine/core/modules/workbench';
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { AIAppEvents } from './ai-app-events';
import type { AIChatParams } from './ai-provider';
import { openAIChat, registerChatPage } from './open-chat';

vi.mock('@affine/core/modules/feature-flag', () => ({
  FeatureFlagService: class {},
}));
vi.mock('@affine/core/modules/workbench', () => ({
  WorkbenchService: class {},
}));

const channel = AIAppEvents.requestOpenWithChat;
const editor = (isConnected = true) =>
  ({
    isConnected,
    store: { id: 'note', workspace: { id: 'workspace' } },
  }) as unknown as EditorHost;

const open = vi.fn();
let isOn = true;
const framework = {
  get: (service: unknown) =>
    service === FeatureFlagService
      ? { flags: { enable_ai: { value: isOn } } }
      : service === WorkbenchService
        ? { workbench: { open } }
        : undefined,
} as never;
const request = (host?: EditorHost, signal = new AbortController().signal) =>
  openAIChat({ framework, host, prompt: 'Why?', markdown: 'Note', signal });

/** A chat that takes what is meant for it. */
function chat(host: EditorHost) {
  const taken: AIChatParams[] = [];
  const subscription = channel.subscribe(params => {
    if (params?.host !== host) return;
    const scope = channel.capture(params);
    if (!scope || !channel.consume(params)) return;
    taken.push(params);
    channel.acknowledge(scope);
  });
  return { taken, close: () => subscription.unsubscribe() };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('BUILD_CONFIG', { isMobileEdition: false });
  isOn = true;
  open.mockReset();
});
afterEach(() => {
  channel.next(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('opening the chat for a plugin', () => {
  test('hands the text to the chat beside the open note, and sends nothing', async () => {
    const host = editor();
    const beside = chat(host);
    const sent = vi.fn();
    const sending = AIAppEvents.requestSendWithChat.subscribe(sent);
    sent.mockClear();
    expect(await request(host)).toBe(true);
    expect(beside.taken).toHaveLength(1);
    expect(beside.taken[0]).toMatchObject({
      addToDraft: true,
      input: 'Why?',
      context: { quote: 'Note', markdown: 'Note' },
    });
    expect(sent.mock.calls.every(([value]) => value === null)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    sending.unsubscribe();
    beside.close();
  });

  test('without a note, opens the page of the chat and waits for it', async () => {
    const host = editor(false);
    const page = chat(host);
    const answer = request();
    expect(open).toHaveBeenCalledWith('/chat', { at: 'active' });
    expect(page.taken).toEqual([]);
    const leave = registerChatPage(host);
    expect(await answer).toBe(true);
    expect(page.taken).toHaveLength(1);
    // While that page is open, its chat takes the next one too.
    expect(await request(editor(false))).toBe(true);
    expect(open).toHaveBeenCalledOnce();
    leave();
    page.close();
  });

  test('on a phone, uses the chat sheet of the open note', async () => {
    vi.stubGlobal('BUILD_CONFIG', { isMobileEdition: true });
    const host = editor();
    const sheet = chat(host);
    expect(await request(host)).toBe(true);
    expect(sheet.taken[0]).toMatchObject({ addToDraft: true, input: 'Why?' });
    expect(open).not.toHaveBeenCalled();
    sheet.close();
  });

  test('is false without a chat, and leaves nothing behind for a later one', async () => {
    isOn = false;
    expect(await request(editor())).toBe(false);
    isOn = true;
    vi.stubGlobal('BUILD_CONFIG', { isMobileEdition: true });
    expect(await request()).toBe(false);
    expect(open).not.toHaveBeenCalled();

    const controller = new AbortController();
    const host = editor();
    const waiting = request(host, controller.signal);
    expect(channel.value?.host).toBe(host);
    controller.abort();
    expect(await waiting).toBe(false);
    expect(channel.value).toBeNull();
  });
});
