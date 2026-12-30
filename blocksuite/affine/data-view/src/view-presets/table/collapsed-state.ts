import type { TableSingleView } from './table-view-manager.js';

/** Collapse is a local session preference, separate from shared group visibility.
 * Use structured keys so delimiters in IDs cannot alias a different group. */
export function collapseKey(view: TableSingleView, groupKey?: string) {
  const grouping = view.data$.value?.groupBy;
  return (
    'affine:table-group:' +
    JSON.stringify([
      view.manager.dataSource.sessionScope,
      view.id,
      grouping?.columnId,
      grouping?.name,
      groupKey,
    ])
  );
}

export function getCollapsedState(key: string) {
  try {
    return sessionStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export function setCollapsedState(key: string, collapsed: boolean) {
  try {
    sessionStorage.setItem(key, JSON.stringify(collapsed));
  } catch {
    // When storage is unavailable, the mounted group still retains its state.
  }
}
