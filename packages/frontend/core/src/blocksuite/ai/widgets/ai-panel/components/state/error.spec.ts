/**
 * @vitest-environment happy-dom
 */
import { expect, onTestFinished, test, vi } from 'vitest';

import {
  type AIError,
  AIProviderFailedError,
  GeneralNetworkError,
} from '../../../../provider/error';
import { AIPanelError } from './error';

vi.unstubAllGlobals();

const show = async (error: AIError) => {
  if (!customElements.get('ai-panel-error'))
    customElements.define('ai-panel-error', AIPanelError);
  const panel = document.createElement('ai-panel-error');
  panel.config = {
    login: vi.fn(),
    upgrade: vi.fn(),
    cancel: vi.fn(),
    responses: [],
    error,
  };
  document.body.append(panel);
  onTestFinished(() => panel.remove());
  await panel.updateComplete;
  return panel.shadowRoot!.querySelector('.error-info')!.textContent!.trim();
};

test('an AI action says what a person can do', async () => {
  expect(await show(new AIProviderFailedError('limit'))).toBe(
    'The AI provider gets too many questions at the moment. Wait a minute, then try again.'
  );
  expect(await show(new GeneralNetworkError('private', true))).toContain(
    'Check your internet connection'
  );
});
