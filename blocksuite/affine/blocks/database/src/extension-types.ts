import type { DataViewDataType, ViewMeta } from '@blocksuite/data-view';

// A database with a view of an unknown type does not open at all, and a column
// of one shows nothing. So the type of a plugin is stored beside a native one,
// which is what clients without that plugin show.
export const extensionBase = { view: 'table', property: 'rich-text' } as const;

type StoredView = DataViewDataType & { extension?: unknown };

/** The view as it is here, where some types of plugins are known. */
export function shownView(
  view: DataViewDataType,
  known: ViewMeta[]
): DataViewDataType {
  const { extension } = view as StoredView;
  const meta =
    view.mode === extensionBase.view &&
    known.find(({ type }) => type === extension);
  return meta ? { ...view, mode: meta.type } : view;
}

/** How a view of this type is stored. */
export function storedType(
  type: string,
  known: ViewMeta[],
  old?: DataViewDataType
) {
  if (known.some(meta => meta.type === type)) {
    return { mode: extensionBase.view, extension: type };
  }
  return { mode: type, ...(old && 'extension' in old && { extension: null }) };
}
