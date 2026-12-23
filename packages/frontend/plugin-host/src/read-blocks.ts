import * as Y from 'yjs';

import { copy, type Json } from './json';
import { abortable, type Lifetime } from './lifetime';
import { assertReadable, callSignal } from './read-permission';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

export type TextRun = { insert: Json; attributes?: Record<string, Json> };
type Block = {
  id: string;
  flavour: string;
  children: string[];
  text: string;
  textRuns?: TextRun[];
  props: Record<string, Json>;
};

// Yjs types its JSON as any, which would satisfy any published type.
export function snapshot(
  id: string,
  block: Y.Map<unknown>,
  includeRuns = false
) {
  const raw: Record<string, Json> = block.toJSON();
  const text = includeRuns && block.get('prop:text');
  return copy<Block>({
    id,
    flavour: raw['sys:flavour'] as string,
    children: (raw['sys:children'] ?? []) as string[],
    text: String(raw['prop:text'] ?? raw['prop:title'] ?? ''),
    ...(includeRuns
      ? { textRuns: text instanceof Y.Text ? text.toDelta() : [] }
      : {}),
    props: Object.fromEntries(
      Object.entries(raw)
        .filter(([key]) => key.startsWith('prop:'))
        .map(([key, value]) => [key.slice(5), value])
    ),
  });
}

export async function readBlocks(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  ws: WorkspaceInfo,
  docId: string,
  ids?: string[],
  includeRuns = false,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const bound = binding.bindDocument(ws, docId, lifetime);
  if (!bound) {
    return undefined;
  }
  const { workspace, document, waitForLoad } = bound;
  // Access can be lost while the note loads.
  const validate = () => {
    bound.validate();
    assertReadable(binding, workspace, docId);
  };
  validate();
  const keys = ids && new Set(ids);
  const read = (doc: Y.Doc) => {
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    const result = [];
    for (const key of keys ?? blocks.keys()) {
      const block = blocks.get(key);
      if (block instanceof Y.Map) {
        result.push(snapshot(key, block, includeRuns));
      }
    }
    return result;
  };
  if (!document.loaded) {
    binding.watchStorage(workspace);
    // Local storage reads are not interruptible, only abandoned. Avoid
    // decoding a large snapshot after the requesting panel has gone away.
    const check = () => {
      signal?.throwIfAborted();
      validate();
    };
    const record = await abortable(
      callSignal(binding, lifetime, signal),
      workspace.engine.doc.storage.getDoc(docId)
    ).catch(error => {
      check();
      throw error;
    });
    check();
    // An editor may have opened during the storage read. Prefer its
    // current state, including edits that have not been flushed yet.
    if (!document.loaded) {
      if (!record) {
        return undefined;
      }
      const temporary = new Y.Doc({ guid: docId });
      try {
        Y.applyUpdate(temporary, record.bin);
        if (temporary.store.pendingStructs || temporary.store.pendingDs) {
          return undefined;
        }
        return read(temporary);
      } finally {
        temporary.destroy();
      }
    }
  }
  await waitForLoad(signal);
  signal?.throwIfAborted();
  validate();
  return read(document.spaceDoc);
}
