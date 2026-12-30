import type { TabViewsMetaSchema } from '../shared-state-schema';

export type TabArrangement =
  | { kind: 'focus' | 'close'; id: string }
  | { kind: 'move'; id: string; nextTo: string; edge: 'left' | 'right' };

/** A layout request is for one exact foreground window snapshot. Verify the
 * calling page and both ends of a move before invoking any native action. */
export function canArrangeTab(
  current: TabViewsMetaSchema,
  expected: string,
  foreground: string,
  action: TabArrangement
) {
  if (
    !action ||
    typeof expected !== 'string' ||
    expected.length > 1_000_000 ||
    expected !== JSON.stringify(current) ||
    !foreground ||
    current.activeWorkbenchId !== foreground
  )
    return false;
  const tabs = current.workbenches;
  const sender = tabs.find(tab => tab.id === foreground);
  const target = tabs.find(tab => tab.id === action.id);
  if (
    !sender ||
    !target ||
    !sender.basename.startsWith('/workspace/') ||
    target.basename !== sender.basename
  )
    return false;
  switch (action.kind) {
    case 'focus':
      return target.id !== sender.id;
    case 'close':
      return target.id !== sender.id && !target.pinned && tabs.length > 1;
    case 'move': {
      const other = tabs.find(tab => tab.id === action.nextTo);
      return (
        (action.edge === 'left' || action.edge === 'right') &&
        !!other &&
        other.id !== target.id &&
        other.basename === sender.basename &&
        !target.pinned &&
        !other.pinned
      );
    }
    default:
      return false;
  }
}
