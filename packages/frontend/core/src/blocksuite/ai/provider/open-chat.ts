import { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { WorkbenchService } from '@affine/core/modules/workbench';
import type { EditorHost } from '@blocksuite/affine/std';
import type { FrameworkProvider } from '@toeverything/infra';

import { AIAppEvents } from './ai-app-events';
import type { AIChatParams } from './ai-provider';

const OPEN_TIMEOUT_MS = 10_000;

let pageHost: EditorHost | undefined;
const waiting = new Set<() => void>();

/** The page of the chat itself has no note. Its host is on no page either. */
export function registerChatPage(host: EditorHost) {
  pageHost = host;
  for (const notify of waiting) notify();
  return () => {
    if (pageHost === host) pageHost = undefined;
  };
}

function chatPage(signal: AbortSignal) {
  return new Promise<EditorHost | undefined>(resolve => {
    const finish = () => {
      if (!pageHost && !signal.aborted) return;
      waiting.delete(finish);
      signal.removeEventListener('abort', finish);
      resolve(pageHost);
    };
    waiting.add(finish);
    signal.addEventListener('abort', finish, { once: true });
    finish();
  });
}

type OpenChatOptions = {
  framework: Pick<FrameworkProvider, 'get'>;
  /** The editor of the open note. */
  host?: EditorHost;
  prompt: string;
  markdown: string;
  signal: AbortSignal;
};

/**
 * Opens the chat beside the open note or, without one, on its own page, and
 * adds to what the user has written there. The user decides whether to send it.
 * Resolves to false if no chat has taken it.
 */
export async function openAIChat({
  framework,
  host,
  prompt,
  markdown,
  signal,
}: OpenChatOptions): Promise<boolean> {
  if (!framework.get(FeatureFlagService).flags.enable_ai.value) return false;
  const limit = AbortSignal.any([signal, AbortSignal.timeout(OPEN_TIMEOUT_MS)]);
  const beside = !pageHost && host?.isConnected ? host : undefined;
  let target = beside ?? pageHost;
  if (!target) {
    // The mobile app only has the chat beside a note.
    if (BUILD_CONFIG.isMobileEdition) return false;
    framework.get(WorkbenchService).workbench.open('/chat', { at: 'active' });
    target = await chatPage(limit);
  }
  if (!target || limit.aborted) return false;
  const params: AIChatParams = {
    host: target,
    addToDraft: true,
    context: markdown ? { quote: markdown, markdown } : {},
    ...(prompt && { input: prompt }),
    ...(!beside && { isPage: true }),
  };
  const channel = AIAppEvents.requestOpenWithChat;
  const request = channel.publish(params);
  if (!request) return false;
  const ended = new Promise<false>(resolve => {
    const end = () => {
      channel.withdraw(request);
      resolve(false);
    };
    if (limit.aborted) end();
    else limit.addEventListener('abort', end, { once: true });
  });
  return await Promise.race([channel.received(request), ended]);
}
