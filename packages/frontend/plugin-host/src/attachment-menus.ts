import { useEffect, useReducer } from 'react';
import type * as Y from 'yjs';

import { attachmentItems, invokeAttachment } from './attachment-actions';
import { mountAttachmentPreview } from './attachment-preview';
import { host, usePluginRevision } from './runtime';

/** Shared by the native attachment titlebar and the image preview controls. */
export function usePluginAttachmentActions(
  model: {
    id: string;
    store: { id: string; spaceDoc: Y.Doc };
  },
  requestId?: string
) {
  usePluginRevision();
  const [, refresh] = useReducer((current: number) => current + 1, 0);
  const { store, id } = model;
  useEffect(
    () => mountAttachmentPreview(store.spaceDoc, id, requestId),
    [store, id, requestId]
  );
  useEffect(() => {
    const binding = host?.binding;
    if (!binding) return;
    const stop = binding.changes.subscribe(change => {
      if (change.docId === store.id) refresh();
    });
    const rights = binding.accessChanged.subscribe(refresh);
    const closed = binding.closed.subscribe(refresh);
    return () => {
      stop();
      rights();
      closed();
    };
  }, [store]);
  if (!host) return [];
  return attachmentItems(host, store.id, id, store.spaceDoc).map(item => ({
    id: item.id,
    title: item.title,
    run: () => invokeAttachment(item),
  }));
}
