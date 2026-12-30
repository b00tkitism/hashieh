import type { AllDocsSnapshot, AllDocsSource } from './all-docs';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import {
  available,
  checkedRows,
  editable,
  validateSource,
} from './page-actions-access';

export type AllDocsGroup = { key: string; items: string[] };
export type AllDocsNative = {
  groups: AllDocsGroup[];
  selectedDocIds: string[];
};
export type AllDocsOptions = { field?: string; filter?: string; sort?: string };

type Choice = { source: AllDocsSource; key: string; id: string; title: string };
const choice = (
  source: AllDocsSource,
  field: { title: string; id: string }
): Choice => ({
  source,
  id: field.id,
  key: source.key + '/' + field.id,
  title: source.provider.title + ' · ' + field.title,
});
const value = (column: Choice, docId: string) => {
  const values = column.source.rows.get(docId)?.values;
  return values && Object.hasOwn(values, column.id)
    ? values[column.id]
    : undefined;
};

/** Native filters and manual inclusions have already run. Keep each occurrence
 * in its group, order ties as the app did and never introduce a new row. */
export function projectAllDocs(
  snapshot: AllDocsSnapshot,
  groups: AllDocsGroup[],
  options: AllDocsOptions = {}
) {
  const { sources, visible, signal } = snapshot;
  const fields = sources.flatMap(source =>
    (source.provider.columns ?? []).map(field => ({
      ...choice(source, field),
      sortable: field.sortable,
    }))
  );
  const filters = sources.flatMap(source =>
    (source.provider.filters ?? []).map(field => choice(source, field))
  );
  const orders = fields
    .filter(field => field.sortable)
    .flatMap(field => [
      { ...field, key: field.key + '/asc', descending: false },
      { ...field, key: field.key + '/desc', descending: true },
    ]);
  const field =
    options.field === undefined
      ? fields[0]
      : fields.find(item => item.key === options.field);
  const filter = filters.find(item => item.key === options.filter);
  const sort = orders.find(item => item.key === options.sort);
  const matches = (docId: string) =>
    !filter ||
    (visible.has(docId) &&
      filter.source.rows.get(docId)?.filterIds?.includes(filter.id));
  const project = (items: string[]) => {
    if (!sort) return items.filter(matches);
    // Sort only authored values, bounded independently of library size.
    const filled: { id: string; cell: string | number }[] = [];
    const rest: string[] = [];
    for (const id of items) {
      if (!matches(id)) continue;
      const cell = visible.has(id) ? value(sort, id) : undefined;
      if (cell === undefined) rest.push(id);
      else filled.push({ id, cell });
    }
    const direction = sort.descending ? -1 : 1;
    filled.sort(
      (a, b) =>
        direction *
        (typeof a.cell === 'number' && typeof b.cell === 'number'
          ? a.cell - b.cell
          : String(a.cell).localeCompare(String(b.cell)))
    );
    return filled.map(item => item.id).concat(rest);
  };
  const result =
    !signal.aborted && (filter || sort)
      ? groups.flatMap(group => {
          const items = project(group.items);
          return items.length ? [{ key: group.key, items }] : [];
        })
      : groups;
  return {
    groups: result,
    fields,
    filters,
    orders,
    field,
    filter,
    sort,
    values(docId: string) {
      if (signal.aborted || !visible.has(docId)) return;
      const cell = field && value(field, docId);
      const badges = sources
        .flatMap(source => {
          const row = source.rows.get(docId);
          return (row?.badgeIds ?? []).flatMap(id => {
            const badge = source.provider.badges?.find(item => item.id === id);
            return badge
              ? [{ ...badge, key: source.key + '/' + id, owner: source.owner }]
              : [];
          });
        })
        .slice(0, 2);
      if (!badges.length && cell === undefined) return;
      return { field, cell, badges };
    },
  };
}

type Location = AllDocsNative & {
  projected: AllDocsGroup[];
  read: () => AllDocsNative;
  signal: AbortSignal;
};

const stale = () => new PluginError('stale', 'All Docs selection changed');
const running = new WeakSet<AllDocsSource>();

export function allDocsActions(
  snapshot: AllDocsSnapshot,
  docId: string,
  location: Location
) {
  const { workspaceId } = snapshot;
  const { groups, projected, selectedDocIds } = location;
  if (snapshot.signal.aborted || location.signal.aborted) return [];
  const selected = [...new Set(selectedDocIds)];
  const targets = [...new Set([docId, ...selected])];
  const check = () => {
    if (snapshot.signal.aborted || location.signal.aborted) throw stale();
    const latest = location.read();
    if (
      latest.groups !== groups ||
      latest.selectedDocIds !== selectedDocIds ||
      latest.selectedDocIds.length !== selected.length ||
      latest.selectedDocIds.some((id, index) => id !== selected[index]) ||
      !targets.every(id => projected.some(group => group.items.includes(id)))
    )
      throw stale();
  };
  return snapshot.sources.flatMap(source => {
    const { provider, context } = source;
    const run = provider.run;
    if (!run || !available(context, docId)) return [];
    return (provider.actions ?? []).map(action => {
      const disabled =
        targets.length > 32 ||
        targets.some(
          id =>
            !available(context, id) || (action.write && !editable(context, id))
        );
      return {
        key: source.key + '/' + action.id,
        title: action.title,
        owner: source.owner,
        disabled,
        async run() {
          check();
          validateSource(context, workspaceId);
          if (disabled)
            throw new PluginError('permission_denied', 'Action unavailable');
          if (running.has(source))
            throw new PluginError('busy', 'A row action is running');
          const controller = new AbortController();
          const signal = AbortSignal.any([
            controller.signal,
            source.signal,
            snapshot.mount,
            location.signal,
          ]);
          const cancel = () =>
            controller.abort(
              new PluginError('permission_denied', 'Access changed')
            );
          snapshot.signal.addEventListener('abort', cancel, { once: true });
          running.add(source);
          let execution: Promise<void> | undefined;
          try {
            await checkedRows(
              context,
              workspaceId,
              targets,
              signal,
              cancel,
              action.write ? 'write' : 'read',
              () => {
                signal.throwIfAborted();
                check();
                validateSource(context, workspaceId);
                snapshot.signal.removeEventListener('abort', cancel);
                const target = { workspaceId, docId, selectedDocIds: selected };
                execution = bounded(() =>
                  abortable(
                    signal,
                    Promise.resolve(run(target, action.id, signal))
                  )
                );
              }
            );
            await execution;
          } finally {
            snapshot.signal.removeEventListener('abort', cancel);
            running.delete(source);
            controller.abort();
          }
        },
      };
    });
  });
}
