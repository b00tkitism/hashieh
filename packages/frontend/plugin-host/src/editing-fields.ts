import type { AffineInlineEditor } from '@blocksuite/affine/shared/types';
import type { EditorHost } from '@blocksuite/affine/std';
import * as Y from 'yjs';

import { range } from './block-access';
import { BlockTree } from './block-tree';
import { isLocked } from './selection';
import { cellFill, lineId } from './table-layout';
import { cellKey, tableFlavour } from './tables';
import { formatAt, hasInlineObject } from './text-diff';

export const editingTargets = [
  'document-title',
  'database-title',
  'table-cell',
  'database-row-title',
  'database-text',
] as const;
type Target = (typeof editingTargets)[number];
export type Field = {
  target: Target;
  workspaceId: string;
  docId: string;
  blockId: string;
  rowId?: string;
  columnId?: string;
};
type Title = HTMLElement & {
  titleText: { yText: Y.Text };
  syncFocusedTitle(expected: string, offset: number): void;
};
type Renderer = HTMLElement & {
  cell: {
    rowId: string;
    propertyId: string;
    property: { type$: { value: string } };
  };
  isEditing$: { value: boolean };
  readonly: boolean;
  value?: { yText?: Y.Text };
};

export type Edit = {
  editor: EditorHost;
  element: HTMLElement;
  field: Field;
  inline?: AffineInlineEditor;
  title?: Title;
  text: Y.Text;
  before: string;
  offset: number;
  selected: number;
};

/** Resolve the native text again. A mounted cell can be recycled, detached or
 * converted to another type without changing any of its DOM identifiers. */
export function ownsField(
  blocks: Y.Map<Y.Map<unknown>>,
  field: Field,
  text: Y.Text
) {
  const { target, blockId, rowId, columnId } = field;
  const block = blocks.get(blockId);
  if (!block || block.get('sys:id') !== blockId || text.doc !== blocks.doc)
    return false;
  const tree = BlockTree.of(blocks);
  const page = tree.page;
  if (!page || !tree.isIn(blockId, page, id => blocks.has(id))) return false;
  if (target === 'document-title')
    return page === blockId && block.get('prop:title') === text;
  if (target === 'table-cell') {
    if (
      block.get('sys:flavour') !== tableFlavour ||
      !rowId ||
      !columnId ||
      !lineId.safeParse(rowId).success ||
      !lineId.safeParse(columnId).success ||
      block.get(cellKey(rowId, columnId)) !== text
    )
      return false;
    cellFill(block, rowId, columnId); // Requires both live lines.
    return true;
  }
  if (block.get('sys:flavour') !== 'affine:database') return false;
  if (target === 'database-title') return block.get('prop:title') === text;
  if (
    !rowId ||
    !columnId ||
    !tree.parentsOf(rowId).includes(blockId) ||
    !blocks.has(rowId)
  )
    return false;
  const columns = block.get('prop:columns');
  if (!(columns instanceof Y.Array) || columns.length > 1024) return false;
  const all = columns
    .toArray()
    .filter((item): item is Y.Map<unknown> => item instanceof Y.Map);
  const column = all.find(item => item.get('id') === columnId);
  if (target === 'database-row-title') {
    // The title is normally a built-in property absent from prop:columns.
    const title = all.find(item => item.get('type') === 'title');
    return (
      (title ? title === column : !column && columnId === 'title') &&
      blocks.get(rowId)?.get('prop:text') === text
    );
  }
  if (column?.get('type') !== 'rich-text') return false;
  const cells = block.get('prop:cells');
  const row = cells instanceof Y.Map && cells.get(rowId);
  const cell = row instanceof Y.Map && row.get(columnId);
  return cell instanceof Y.Map && cell.get('value') === text;
}

function fromInline(
  editor: EditorHost,
  rich: HTMLElement,
  inline: AffineInlineEditor
): Field | undefined {
  const { store } = editor;
  const note = { workspaceId: store.workspace.id, docId: store.id };
  const docTitle = rich.closest<
    HTMLElement & { doc: unknown; inlineEditor: unknown }
  >('doc-title');
  if (docTitle) {
    const viewport = docTitle.closest(
      '.affine-page-viewport, .affine-edgeless-viewport'
    );
    const blockId = store.root?.id;
    if (
      blockId &&
      docTitle.doc === store &&
      docTitle.inlineEditor === inline &&
      viewport?.querySelector('editor-host') === editor
    )
      return { ...note, target: 'document-title', blockId };
    return;
  }
  if (rich.closest('editor-host') !== editor) return;
  const container = rich.closest<HTMLElement>('affine-table,affine-database');
  const blockId = container?.dataset.blockId;
  if (!blockId) return;
  if (container?.matches('affine-table')) {
    const cell = rich.closest<HTMLElement>('td[data-row-id][data-column-id]');
    if (!cell) return;
    const { rowId, columnId } = cell.dataset;
    if (rowId && columnId)
      return { ...note, target: 'table-cell', blockId, rowId, columnId };
    return;
  }
  const renderer = rich.closest<Renderer>(
    '[data-testid="title"],[data-testid="rich-text"]'
  );
  if (
    !renderer?.isEditing$?.value ||
    renderer.readonly ||
    renderer.value?.yText !== inline.yText
  )
    return;
  const { rowId, propertyId: columnId, property } = renderer.cell;
  const type = property.type$.value;
  if (type !== 'title' && type !== 'rich-text') return;
  return {
    ...note,
    blockId,
    rowId,
    columnId,
    target: type === 'title' ? 'database-row-title' : 'database-text',
  };
}

/** Only the initial capture can include selected characters. A pending
 * suggestion still requires an exact collapsed caret in the same editor. */
export function focusedField(
  editor?: EditorHost,
  initial = false
): Edit | undefined {
  const active = document.activeElement;
  if (
    !editor?.isConnected ||
    editor.store.readonly ||
    !active ||
    active === document.body ||
    document.hidden ||
    active.closest('[inert],[hidden],[aria-hidden=true]')
  )
    return;
  const { store } = editor;
  let element: HTMLElement;
  let field: Field | undefined;
  let text: Y.Text;
  let offset: number;
  let selected: number;
  let inline: AffineInlineEditor | undefined;
  let title: Title | undefined;
  if (active instanceof HTMLTextAreaElement) {
    title = active.closest<Title>('affine-database-title') ?? undefined;
    const blockId =
      title?.closest<HTMLElement>('affine-database')?.dataset.blockId;
    if (
      !title ||
      !blockId ||
      !active.matches('[data-block-is-database-title=true]') ||
      active.closest('editor-host') !== editor ||
      active.readOnly ||
      active.disabled
    )
      return;
    field = {
      target: 'database-title',
      docId: store.id,
      workspaceId: store.workspace.id,
      blockId,
    };
    element = active;
    text = title.titleText.yText;
    offset = active.selectionStart;
    selected = active.selectionEnd - offset;
  } else {
    const selection = document.getSelection();
    const node = selection?.focusNode;
    const rich = (
      node instanceof Element ? node : node?.parentElement
    )?.closest<HTMLElement & { inlineEditor?: AffineInlineEditor }>(
      'rich-text'
    );
    inline = rich?.inlineEditor;
    const root = inline?.rootElement;
    if (
      !rich ||
      !inline ||
      !root ||
      !selection?.rangeCount ||
      !root.contains(node ?? null) ||
      !root.contains(selection.anchorNode) ||
      !(active.contains(root) || root.contains(active)) ||
      inline.isReadonly ||
      inline.isComposing ||
      !root.isConnected
    )
      return;
    const at = inline.toInlineRange(selection.getRangeAt(0));
    if (!at) return;
    element = root;
    offset = at.index;
    selected = at.length;
    text = inline.yText;
    field = fromInline(editor, rich, inline);
  }
  if (
    !field ||
    (!initial && selected) ||
    !(text instanceof Y.Text) ||
    text.length > 65536 ||
    !store.isEditable(field.blockId) ||
    isLocked(editor, field.blockId) ||
    !ownsField(store.spaceDoc.getMap<Y.Map<unknown>>('blocks'), field, text)
  )
    return;
  const before = text.toString();
  if (
    text.length !== before.length ||
    offset + selected > text.length ||
    (active instanceof HTMLTextAreaElement && active.value !== before)
  )
    return;
  return {
    editor,
    element,
    field,
    inline,
    title,
    text,
    before,
    offset,
    selected,
  };
}

export function unchanged(edit: Edit, editor?: EditorHost) {
  if (edit.editor !== editor) return false;
  const now = focusedField(editor);
  return (
    !!now &&
    now.text === edit.text &&
    now.offset === edit.offset &&
    now.before === edit.before &&
    now.element === edit.element &&
    now.inline === edit.inline &&
    now.title === edit.title &&
    now.field.target === edit.field.target &&
    now.field.blockId === edit.field.blockId &&
    now.field.rowId === edit.field.rowId &&
    now.field.columnId === edit.field.columnId
  );
}

/** All replacements are nonempty suffixes at the caret. Never turn a
 * placeholder, protected mark or part of a surrogate pair into ordinary text. */
export function replaceable(
  { text, offset }: Edit,
  start: number,
  replacement?: string
) {
  const length = offset - start;
  // Deleting a complete separator can merge adjacent native references.
  if (
    length <= 0 ||
    replacement === '' ||
    text.length - length + (replacement?.length ?? 0) > 65536
  )
    return false;
  range(text, start, length);
  let index = 0;
  const runs = text.toDelta();
  if (runs.length > 4096) return false;
  for (const { insert, attributes } of runs) {
    if (typeof insert !== 'string') return false;
    const end = index + insert.length;
    if (
      index < offset &&
      end > start &&
      (hasInlineObject(attributes) || attributes?.code)
    )
      return false;
    index = end;
  }
  return true;
}

export function replaceField(edit: Edit, start: number, replacement: string) {
  const { text, offset } = edit;
  if (!replaceable(edit, start, replacement)) return false;
  text.insert(start, replacement, formatAt(text, start));
  text.delete(start + replacement.length, offset - start);
  return true;
}

/** No synthetic input events. The title textarea holds its own focused draft. */
export async function redraw(edit: Edit, offset: number) {
  const { inline, title, element, before } = edit;
  if (title) title.syncFocusedTitle(before, offset);
  if (
    inline &&
    inline.rootElement === element &&
    element.isConnected &&
    element.contains(document.getSelection()?.focusNode ?? null)
  ) {
    inline.setInlineRange({ index: offset, length: 0 });
    await inline.waitForUpdate();
  }
}
