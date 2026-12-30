/**
 * @vitest-environment happy-dom
 */
import { AIAppEvents } from '@affine/core/blocksuite/ai/provider/ai-app-events';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@affine/core/blocksuite/ai/effects/app', () => ({
  registerAIAppEffects: vi.fn(),
}));

import { useChatPreviewOpen } from './chat';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function Probe({
  chatContent,
  label,
}: {
  chatContent: { isPreviewPanelOpen: boolean } | null;
  label: string;
}) {
  const open = useChatPreviewOpen(chatContent);
  return <div data-testid={label}>{String(open)}</div>;
}

test('useChatPreviewOpen isolates side-by-side chats and resets when chatContent unmounts', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const first = Object.assign(document.createElement('div'), {
    isPreviewPanelOpen: false,
  });
  const second = Object.assign(document.createElement('div'), {
    isPreviewPanelOpen: false,
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);

  act(() => {
    root.render(
      <>
        <Probe chatContent={first} label="first" />
        <Probe chatContent={second} label="second" />
      </>
    );
  });

  const value = (label: string) =>
    container.querySelector(`[data-testid="${label}"]`)?.textContent;

  expect(value('first')).toBe('false');
  expect(value('second')).toBe('false');

  // Opening preview in first chat only affects first view.
  act(() => {
    first.isPreviewPanelOpen = true;
    AIAppEvents.previewPanelOpenChange.next(first);
  });
  expect(value('first')).toBe('true');
  expect(value('second')).toBe('false');

  // Closing preview in second chat does not disturb first view.
  act(() => {
    second.isPreviewPanelOpen = false;
    AIAppEvents.previewPanelOpenChange.next(second);
  });
  expect(value('first')).toBe('true');
  expect(value('second')).toBe('false');

  // When chatContent becomes null, preview state resets to false.
  act(() => {
    root.render(
      <>
        <Probe chatContent={null} label="first" />
        <Probe chatContent={second} label="second" />
      </>
    );
  });
  expect(value('first')).toBe('false');
  expect(value('second')).toBe('false');

  act(() => root.unmount());
});
