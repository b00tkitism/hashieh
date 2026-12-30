import type * as Y from 'yjs';

// Opening PeekView only accepts navigation. A standalone tab can already
// display the same PDF. Count only the renderer for this particular request.
const active = new WeakMap<Y.Doc, Map<string, string>>();

export function mountAttachmentPreview(
  body: Y.Doc,
  id: string,
  requestId?: string
) {
  if (!requestId) return;
  const views = active.get(body) ?? new Map<string, string>();
  active.set(body, views);
  views.set(requestId, id);
  return () => {
    if (views.get(requestId) === id) views.delete(requestId);
  };
}

export function previewMounted(body: Y.Doc, id: string, requestId: string) {
  return active.get(body)?.get(requestId) === id;
}
