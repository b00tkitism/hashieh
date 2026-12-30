import { ImageSelection } from '@blocksuite/affine/shared/selection';
import {
  BlockSelection,
  type EditorHost,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/affine/std';
import { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
import type { BaseSelection } from '@blocksuite/affine/store';

import { range as checkRange } from './block-access';
import { PluginError } from './errors';
import type { Kind, Target } from './targets';

/** What `selection.set` needs. The host finds out the rest. */
export type Place = Pick<
  Target,
  'workspace' | 'doc' | 'id' | 'offset' | 'length'
> &
  Partial<Pick<Target, 'kind' | 'revision' | 'selected'>>;

type Selected = { id: string; kind: Kind; selected?: string };

const invalid = (message: string) => new PluginError('invalid', message);

/** The text selected in a cell, which is none of the block's own. */
function cellText(editor: EditorHost, blockId: string) {
  const native = editor.std.range.value;
  const block = editor.view.getBlock(blockId);
  return native && block?.contains(native.commonAncestorContainer)
    ? native.toString()
    : '';
}

/** What the user selected, apart from the lines between two others. */
export function selections(editor: EditorHost): Selected[] {
  return editor.std.selection.value.flatMap((item): Selected[] => {
    if (item instanceof TextSelection) {
      const ids = [item.from.blockId, item.to?.blockId ?? item.from.blockId];
      return [...new Set(ids)].map(id => ({ id, kind: 'text' }));
    }
    if (item instanceof SurfaceSelection) {
      // Shapes and connectors are no blocks. ctx.canvas has their selection.
      return item.editing
        ? []
        : item.elements.map(id => ({ id, kind: 'canvas' }));
    }
    const id = item.blockId;
    if (item instanceof BlockSelection) {
      return [{ id, kind: 'block' }];
    }
    if (item.type === 'image') {
      return [{ id, kind: 'image' }];
    }
    // Tables and databases have selections of their own, also for the caret.
    return ['table', 'database'].includes(item.type)
      ? [{ id, kind: 'cell', selected: cellText(editor, id) }]
      : [];
  });
}

export function isLocked(editor: EditorHost, id: string) {
  const gfx = editor.std.getOptional(GfxControllerIdentifier);
  // Blocks of a page have no lock.
  const element = gfx?.getElementById(id);
  return !!element && 'isLocked' in element && element.isLocked();
}

function selectText(
  editor: EditorHost,
  places: Place[],
  between: (selection: TextSelection) => Target[]
) {
  const { selection } = editor.std;
  const point = ({ id, offset, length }: Place) => {
    const text = editor.store.getBlock(id)?.model.text;
    if (!text) {
      throw invalid('Block has no text');
    }
    checkRange(text.yText, offset, length);
    return { blockId: id, index: offset, length };
  };
  const [first, ...rest] = places;
  const last = rest.pop();
  const from = point(first);
  const to = last ? point(last) : null;
  const created = selection.create(TextSelection, { from, to });
  if (last) {
    const lengthOf = (id: string) =>
      editor.store.getBlock(id)?.model.text?.length ?? 0;
    const middle = between(created);
    if (
      first.offset + first.length !== lengthOf(first.id) ||
      last.offset !== 0 ||
      middle.length !== rest.length ||
      middle.some(
        ({ id }, i) =>
          id !== rest[i].id ||
          (rest[i].offset !== -1 &&
            (rest[i].offset !== 0 || rest[i].length !== lengthOf(id)))
      )
    ) {
      throw invalid('Several texts have to follow each other without a gap');
    }
  }
  return created;
}

/** Select what the plugin names, or nothing for an empty list. */
export function selectPlaces(
  editor: EditorHost | undefined,
  places: Place[],
  find: (editor: EditorHost, id: string) => Target | undefined,
  between: (editor: EditorHost, selection: TextSelection) => Target[]
) {
  if (!editor) {
    throw new PluginError('unavailable', 'No active editor');
  }
  const { selection } = editor.std;
  if (!places.length) {
    selection.clear();
    return;
  }
  for (const place of places) {
    const target = find(editor, place.id);
    if (
      target?.doc !== place.doc ||
      target.workspace !== place.workspace ||
      (place.revision !== undefined && place.revision !== target.revision)
    ) {
      throw new PluginError(
        'stale',
        'Selection belongs to a different document or block, or to older text'
      );
    }
  }
  const ids = places.map(({ id }) => id);
  // After a dialog, nothing has the focus. An editor without it would neither
  // show the text as selected nor get the next key. A field keeps the focus.
  const show = (selected: BaseSelection[]) => {
    const focused = document.activeElement;
    if (!focused || focused === document.body) {
      editor.focus({ preventScroll: true });
    }
    selection.setGroup('note', selected);
  };
  if (new Set(ids).size !== ids.length) {
    throw invalid('A block is selected twice');
  }
  if (places[0].offset !== -1) {
    const created = selectText(editor, places, found => between(editor, found));
    show([created]);
    return;
  }
  if (places.some(({ offset, length }) => offset !== -1 || length !== 0)) {
    throw invalid('Text and whole blocks cannot be selected together');
  }
  const kinds = new Set(places.map(({ kind = 'block' }) => kind));
  // Whole blocks inside a range of text are of this kind too.
  const kind = kinds.size === 1 ? places[0].kind : undefined;
  if (kinds.size > 1 || kind === 'text') {
    throw invalid('Different kinds of selections cannot be combined');
  }
  if (kind === 'cell') {
    throw invalid('Cells cannot be selected. Pass the kind "block"');
  }
  if (kind === 'canvas') {
    const gfx = editor.std.getOptional(GfxControllerIdentifier);
    if (!gfx || ids.some(id => !gfx.getElementById(id))) {
      throw new PluginError('unavailable', 'The canvas is not open');
    }
    gfx.selection.set({ elements: ids, editing: false });
    return;
  }
  const isImage = (id: string) =>
    editor.store.getBlock(id)?.flavour === 'affine:image';
  if (kind === 'image' && !ids.every(isImage)) {
    throw invalid('Only images can be selected as images');
  }
  const Type = kind === 'image' ? ImageSelection : BlockSelection;
  show(ids.map(blockId => selection.create(Type, { blockId })));
}

/** The parts of one line touch each other, such as bold and plain text. */
function join(rects: DOMRect[]) {
  const lines: DOMRect[] = [];
  for (const rect of rects) {
    const line = lines.at(-1);
    const overlap = line
      ? Math.min(line.bottom, rect.bottom) - Math.max(line.top, rect.top)
      : 0;
    if (
      line &&
      overlap > Math.min(line.height, rect.height) / 2 &&
      rect.left <= line.right + 1 &&
      rect.right >= line.left - 1
    ) {
      const left = Math.min(line.left, rect.left);
      const top = Math.min(line.top, rect.top);
      lines[lines.length - 1] = new DOMRect(
        left,
        top,
        Math.max(line.right, rect.right) - left,
        Math.max(line.bottom, rect.bottom) - top
      );
    } else {
      lines.push(rect);
    }
  }
  return lines;
}

/** Where a range of text is on the screen. */
function rangeRects(range: Range): DOMRect[] {
  const found: DOMRect[] = [];
  if (!range.collapsed) {
    // A range also reports the boxes of the elements that it contains.
    const walker = document.createTreeWalker(
      range.commonAncestorContainer,
      NodeFilter.SHOW_TEXT
    );
    let node: Node | null = walker.currentNode;
    for (; node; node = walker.nextNode()) {
      if (node.nodeType !== Node.TEXT_NODE || !range.intersectsNode(node)) {
        continue;
      }
      const part = document.createRange();
      part.selectNodeContents(node);
      if (node === range.startContainer) {
        part.setStart(node, range.startOffset);
      }
      if (node === range.endContainer) {
        part.setEnd(node, range.endOffset);
      }
      found.push(...[...part.getClientRects()].filter(({ width }) => width));
    }
  }
  if (found.length) {
    return join(found);
  }
  const box = range.getClientRects()[0] ?? range.getBoundingClientRect();
  if (box.height) {
    return [box];
  }
  // An empty line has a caret without a rectangle.
  const { startContainer: start } = range;
  const element = start instanceof Element ? start : start.parentElement;
  const line = element?.closest('v-line')?.getBoundingClientRect();
  if (!line) {
    return [];
  }
  const rtl = !!element && getComputedStyle(element).direction === 'rtl';
  return [new DOMRect(rtl ? line.right : line.left, line.top, 0, line.height)];
}

/** Where a place is on the screen now. Empty if it is gone or not drawn. */
export function rectsOf(editor: EditorHost, at: Place) {
  const { range, selection } = editor.std;
  if (at.offset === -1) {
    const block = editor.querySelector(
      `[data-block-id="${CSS.escape(at.id)}"]`
    );
    if (!block) {
      return [];
    }
    const native = range.value;
    if (
      at.kind === 'cell' &&
      at.selected &&
      native &&
      cellText(editor, at.id) === at.selected
    ) {
      return rangeRects(native);
    }
    return [block.getBoundingClientRect()];
  }
  const { offset, length } = at;
  const size = editor.store.getBlock(at.id)?.model.text?.length ?? -1;
  if (!(offset >= 0 && length >= 0 && offset + length <= size)) {
    return [];
  }
  const found = range.textSelectionToRange(
    selection.create(TextSelection, {
      from: { blockId: at.id, index: offset, length },
      to: null,
    })
  );
  return found ? rangeRects(found) : [];
}
