import type { EditorHost } from '@blocksuite/affine/std';

import type { AIChatEventScope } from './chat-request-channel';

export type AIChatTargetScope = AIChatEventScope & { dispose: () => void };

const targets = new Set<{
  getHost: () => EditorHost | null | undefined;
  capture: () => AIChatTargetScope;
}>();
const listeners = new Set<() => void>();

export function refreshChatRequestTargets() {
  for (const listener of Array.from(listeners)) listener();
}

export function bindChatRequestScope(
  getHost: () => EditorHost | null | undefined,
  capture: () => AIChatTargetScope
) {
  const target = { getHost, capture };
  targets.add(target);
  refreshChatRequestTargets();
  return () => {
    if (targets.delete(target)) refreshChatRequestTargets();
  };
}

export function captureChatRequestTargets(host: EditorHost): AIChatTargetScope {
  const selected = new Set(
    Array.from(targets).filter(target => target.getHost() === host)
  );
  const scopes: AIChatTargetScope[] = [];
  const cleanups: (() => void)[] = [];
  const controller = new AbortController();
  let disposed = false;
  const matches = () => {
    const current = Array.from(targets).filter(
      target => target.getHost() === host
    );
    return (
      current.length === selected.size &&
      current.every(target => selected.has(target))
    );
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    listeners.delete(invalidate);
    for (const cleanup of cleanups.splice(0)) cleanup();
    for (const scope of scopes.splice(0)) scope.dispose();
    controller.abort();
  };
  const isCurrent = () =>
    !disposed && matches() && scopes.every(scope => scope.isCurrent());
  const invalidate = () => {
    if (!isCurrent()) dispose();
  };
  listeners.add(invalidate);
  try {
    for (const target of selected) {
      if (disposed) break;
      const scope = target.capture();
      if (disposed) {
        scope.dispose();
        break;
      }
      scopes.push(scope);
      scope.signal.addEventListener('abort', dispose, { once: true });
      cleanups.push(() => scope.signal.removeEventListener('abort', dispose));
      if (scope.signal.aborted) dispose();
    }
    invalidate();
    return {
      signal: controller.signal,
      isCurrent,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
