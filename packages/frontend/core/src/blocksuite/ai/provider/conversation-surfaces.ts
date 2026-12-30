import type { AIChatContent } from '../components/ai-chat-content/ai-chat-content';

/** Only the mounted native chat surfaces for this page. Conversation
 * history, composer state, and account data stay with their owner. */
const mounted = new Set<AIChatContent>();
const listeners = new Set<() => void>();

function changed() {
  for (const listener of listeners) listener();
}

export function mountConversationSurface(surface: AIChatContent) {
  mounted.add(surface);
  changed();
  return () => {
    mounted.delete(surface);
    changed();
  };
}

export function updateConversationSurface(surface: AIChatContent) {
  if (mounted.has(surface)) changed();
}

export function conversationSurfaces() {
  return [...mounted];
}

export function watchConversationSurfaces(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** A collapsed desktop sidebar may still overlap the viewport by a few
 * pixels. The active native tab, open state and usable area all matter. */
export function usableChatArea(
  rect: Pick<
    DOMRectReadOnly,
    'top' | 'bottom' | 'left' | 'right' | 'width' | 'height'
  >,
  width: number,
  height: number,
  sidebar?: { open: boolean; tab?: string }
) {
  if (sidebar && (!sidebar.open || sidebar.tab !== 'chat')) return false;
  const visibleWidth = Math.min(width, rect.right) - Math.max(0, rect.left);
  const visibleHeight = Math.min(height, rect.bottom) - Math.max(0, rect.top);
  return (
    visibleWidth >= 44 &&
    visibleHeight >= 44 &&
    visibleWidth * visibleHeight >= (rect.width * rect.height) / 2
  );
}
