import type * as Y from 'yjs';

import type { References } from './block-types';
import type { DataContext } from './doc-handle';
import { isDenied } from './read-permission';
import type { Workspace } from './workspace';
import { workspaceFiles } from './workspace-files';

type Blocks = Y.Map<Y.Map<unknown>>;

function* elementsOf(blocks: Blocks) {
  for (const block of blocks.values()) {
    if (block.get('sys:flavour') === 'affine:surface') {
      const box = block.get('prop:elements') as Y.Map<unknown> | undefined;
      const elements = box?.get?.('value') as Blocks | undefined;
      if (elements) {
        yield elements;
      }
    }
  }
}

/** What new blocks of a note can refer to. A note to be has no blocks. */
export function referencesOf(
  { binding, files }: Pick<DataContext, 'binding' | 'files'>,
  workspace: Workspace,
  blocks?: Blocks
): References {
  const { docs } = workspace.docCollection;
  const { session } = binding;
  return {
    file(key) {
      const { verified, released } = workspaceFiles(files, session);
      const known = verified.get(key) ?? released.get(key);
      if (known) {
        return known;
      }
      // A file that the note shows already.
      for (const block of blocks?.values() ?? []) {
        if (block.get('prop:sourceId') === key) {
          const size = Number(block.get('prop:size'));
          const mime = block.get('prop:type');
          return {
            ...(size > 0 && { size }),
            ...(typeof mime === 'string' && { mime }),
          };
        }
      }
      return undefined;
    },
    hasNote: id => docs.has(id) && !isDenied(binding, workspace, id),
    element(id) {
      for (const elements of blocks ? elementsOf(blocks) : []) {
        const type = elements.get(id)?.get('type');
        if (typeof type === 'string') {
          return type;
        }
      }
      const block = blocks?.get(id);
      // Notes, frames and cards on the canvas are blocks of their own.
      return block?.has('prop:xywh')
        ? String(block.get('sys:flavour'))
        : undefined;
    },
  };
}
