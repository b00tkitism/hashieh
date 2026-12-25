/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  AIProviderFailedError,
  RequestNotKeptError,
} from '../../provider/error';
import { AffineAIPanelWidget } from './ai-panel';

vi.unstubAllGlobals();
customElements.define('ai-panel-test', AffineAIPanelWidget);

const press = (key: string) => {
  const event = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
  });
  document.body.dispatchEvent(event);
  return event.defaultPrevented;
};

beforeEach(() => void vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('a second Enter does not reach the editor, and other keys do', () => {
  const panel = new AffineAIPanelWidget();
  panel.generate = vi.fn();
  const editor = vi.fn();
  document.addEventListener('keydown', editor);
  panel['_inputFinish']('question');
  expect(panel.generate).toHaveBeenCalledOnce();
  expect(press('Enter')).toBe(true);
  expect(editor).not.toHaveBeenCalled();
  expect(press('a')).toBe(false);
  expect(editor).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(500);
  expect(press('Enter')).toBe(false);
  expect(editor).toHaveBeenCalledTimes(2);
  document.removeEventListener('keydown', editor);
});

test('a click outside never removes the only copy of a question', () => {
  const panel = new AffineAIPanelWidget();
  const errorStateConfig = { error: new RequestNotKeptError('', 'words') };
  panel.config = { errorStateConfig } as never;
  panel.hide = vi.fn();
  panel.state = 'error';
  panel['_clickOutside']();
  expect(panel.hide).not.toHaveBeenCalled();
  Object.assign(errorStateConfig, { error: new AIProviderFailedError('key') });
  panel['_clickOutside']();
  expect(panel.hide).toHaveBeenCalledOnce();
});
