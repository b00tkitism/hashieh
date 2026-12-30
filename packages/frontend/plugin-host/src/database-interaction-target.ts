import type {
  DatabaseBlockComponent,
  DatabaseBlockDataSource,
} from '@blocksuite/affine/blocks/database';
import type { EditorHost } from '@blocksuite/affine/std';
import type * as Y from 'yjs';

import { BlockTree } from './block-tree';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

export const missingRow = () =>
  new PluginError('not_found', 'Database row unavailable');
export const noDatabaseView = () =>
  new PluginError(
    'unavailable',
    'Open the native database on the current page'
  );
export const tooLarge = () =>
  new PluginError('limit', 'Choose a smaller database view');

export type DatabaseTarget = ReturnType<typeof resolveDatabaseTarget>;

// Use the actual mounted renderer. A new data source would have its own
// current view, search term, row lock and selection.
export function resolveDatabaseTarget(
  editor: EditorHost | undefined,
  body: Y.Doc,
  blockId: string
) {
  if (
    !editor?.isConnected ||
    editor.store.spaceDoc !== body ||
    !validId(blockId)
  )
    throw noDatabaseView();
  const blocks = body.getMap<Y.Map<unknown>>('blocks');
  if (blocks.size > 200000) throw tooLarge();
  const model = blocks.get(blockId);
  const block = editor.view.getBlock(blockId) as
    | DatabaseBlockComponent
    | undefined;
  if (
    !block?.isConnected ||
    block.host !== editor ||
    block.viewType !== 'display' ||
    !block.matches('affine-database') ||
    block.closest('editor-host') !== editor ||
    block.closest('affine-page-root')?.closest('editor-host') !== editor ||
    block.model.store !== editor.store ||
    model?.get('sys:flavour') !== 'affine:database' ||
    model.get('sys:id') !== blockId ||
    block.model.yBlock !== model
  )
    throw noDatabaseView();
  const tree = BlockTree.of(blocks);
  const parents = tree.parentsOf(blockId);
  const parent = parents[0];
  const page = tree.page;
  if (
    !page ||
    parents.length !== 1 ||
    blocks.get(parent)?.get('sys:flavour') !== 'affine:note' ||
    !tree.isIn(blockId, page, id => blocks.has(id))
  )
    throw noDatabaseView();
  const renderer = block.querySelector('affine-data-view-renderer');
  if (!renderer?.isConnected || renderer.closest('affine-database') !== block)
    throw noDatabaseView();
  const root = renderer.logic;
  const logic = root?.currentView$.peek();
  const source = root?.config.dataSource as DatabaseBlockDataSource | undefined;
  if (
    !logic ||
    !source ||
    root.dataViewRenderer !== renderer ||
    logic.root !== root ||
    source.doc !== editor.store ||
    source.blockId !== blockId
  )
    throw noDatabaseView();
  const { view } = logic;
  const viewId = view.id;
  if (
    !validId(viewId) ||
    view.manager !== source.viewManager ||
    // The manager and the renderer construct distinct SingleView instances.
    // Use the renderer for search/selection, and verify its current tab and mode.
    view.manager.currentViewId$.peek() !== viewId ||
    source.viewDataGet(viewId)?.mode !== view.type ||
    root.currentViewId$.peek() !== viewId ||
    (view.type !== 'table' && view.type !== 'kanban')
  )
    throw noDatabaseView();
  return {
    editor,
    block,
    blocks,
    blockId,
    renderer,
    root,
    source,
    logic,
    view,
    viewId,
  };
}

export function databaseRow(target: DatabaseTarget, rowId: string) {
  const { blocks, blockId } = target;
  if (!validId(rowId)) throw missingRow();
  const parents = BlockTree.of(blocks).parentsOf(rowId);
  const row = blocks.get(rowId);
  const type = row?.get('sys:flavour');
  if (
    !row ||
    row.get('sys:id') !== rowId ||
    (type !== 'affine:paragraph' && type !== 'affine:list') ||
    parents.length !== 1 ||
    parents[0] !== blockId
  )
    throw missingRow();
  return row;
}
