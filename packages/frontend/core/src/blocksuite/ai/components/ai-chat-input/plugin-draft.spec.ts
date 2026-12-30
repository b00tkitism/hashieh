/**
 * @vitest-environment happy-dom
 */
import { html } from 'lit';
import { afterEach, expect, test, vi } from 'vitest';

import { AIChatInput } from './ai-chat-input';

const hooks = vi.hoisted(() => ({
  hasInterface: () => true,
  openInterface: vi.fn(),
  subscribe: () => () => {},
}));
vi.mock('@affine-ext/host/ai', () => ({ getPluginAI: () => hooks }));
vi.unstubAllGlobals();

class PluginInput extends AIChatInput {
  override render() {
    return html`<textarea @input=${this['_handleInput']}></textarea>`;
  }
}
customElements.define('plugin-draft-input', PluginInput);

async function setup() {
  const input = new PluginInput();
  input.host = {} as AIChatInput['host'];
  input.workspaceId = 'ws';
  input.docId = 'doc';
  input.aiModelService = {
    setScope: vi.fn(),
  } as unknown as AIChatInput['aiModelService'];
  input.affineFeatureFlagService = {
    flags: { enable_ai: { value: true } },
  } as unknown as AIChatInput['affineFeatureFlagService'];
  input.chatContextValue = {
    messages: [],
    status: 'idle',
    error: null,
    images: [],
    abortController: null,
    snapshot: null,
    html: null,
    combinedElementsMarkdown: null,
    docs: ['kept'],
    attachments: [],
    quote: 'existing',
    markdown: '**existing**',
  };
  input.updateContext = patch => {
    input.chatContextValue = { ...input.chatContextValue, ...patch };
  };
  document.body.append(input);
  await input.updateComplete;
  return input;
}
afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllMocks();
});

test('appending preserves native prompt, quoted selection, markdown and existing sources', async () => {
  const input = await setup();
  input['restoreInput']('keep\r\nme');
  expect(input['appendContribution']('action', 'پرسش')).toBe(true);
  expect(input['exportInput']).toBe('keep\r\nme\n\nپرسش');
  expect(input['appendContribution']('context', 'label\n\nliteral')).toBe(true);
  expect(input.chatContextValue).toMatchObject({
    quote: 'existing\n\nlabel\n\nliteral',
    markdown: '**existing**\n\nlabel\n\nliteral',
    docs: ['kept'],
    messages: [],
  });
});

test('no partial draft changes if the combined text exceeds the limit', async () => {
  const input = await setup();
  input['restoreInput']('original');
  expect(input['appendContribution']('action', 'x'.repeat(8000))).toBe(false);
  expect(input['appendContribution']('context', 'x'.repeat(32768))).toBe(false);
  expect(input.textarea.value).toBe('original');
  expect(input.chatContextValue.quote).toBe('existing');
  expect(input.chatContextValue.markdown).toBe('**existing**');
});

test('script clicks and a transmitting composer cannot trigger a provider', async () => {
  const input = await setup();
  await input['openExtensions'](new MouseEvent('click'));
  expect(hooks.openInterface).not.toHaveBeenCalled();
  input.chatContextValue = {
    ...input.chatContextValue,
    status: 'transmitting',
  };
  expect(input['acceptsContribution']).toBe(false);
});

test('a pending picker is scoped to the unchanged composer, input and context', async () => {
  const input = await setup();
  const first = input['captureRequestTarget']();
  expect(first.isCurrent()).toBe(true);
  input.textarea.value = 'user edit';
  await input['_handleInput']();
  expect(first.signal.aborted).toBe(true);
  const second = input['captureRequestTarget']();
  input.updateContext({ quote: 'user selection' });
  await input.updateComplete;
  expect(second.signal.aborted).toBe(true);
  const third = input['captureRequestTarget']();
  input.remove();
  expect(third.signal.aborted).toBe(true);
});
