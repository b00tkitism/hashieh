import type { RichText } from '@blocksuite/affine-rich-text';
import { Text } from '@blocksuite/store';

/**
 * What Undo in a cell can change: its text and those of the cells that the
 * database shows. Other values, and what a view hides, wait until the user
 * leaves the cell.
 */
export function databaseUndoScope(cell: Element) {
  const root = cell.closest('affine-database') ?? cell;
  return [...root.querySelectorAll<RichText>('rich-text')].map(({ yText }) =>
    yText instanceof Text ? yText.yText : yText
  );
}
