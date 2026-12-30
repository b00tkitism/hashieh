import { computed, type ReadonlySignal } from '@preact/signals-core';

import { createTraitKey } from '../traits/key.js';
import type { Row, SingleView } from '../view-manager/index.js';
import { evalSort } from './eval.js';
import type { Sort, SortBy } from './types.js';

export class SortManager {
  hasSort$ = computed(() => this.sortList$.value.length > 0);

  setSortList = (sortList: SortBy[]) => {
    this.ops.setSortList({
      manuallySort: [],
      ...this.sort$.value,
      sortBy: sortList,
    });
  };

  sort = (rows: Row[]) => {
    if (!this.sort$.value) {
      return rows;
    }
    const compare = evalSort(
      { ...this.sort$.value, sortBy: this.sortList$.value },
      this.view
    );
    if (!compare) {
      return rows;
    }
    const newRows = rows.slice();
    newRows.sort(compare);
    return newRows;
  };

  sortList$ = computed(() => {
    const keys = this.sort$.value?.sortBy ?? [];
    if (!keys.length) return [];
    const columns = new Set(
      this.view.propertiesRaw$.value.map(property => property.id)
    );
    return keys.filter(item => columns.has(item.ref.name));
  });

  constructor(
    readonly sort$: ReadonlySignal<Sort | undefined>,
    readonly view: SingleView,
    private readonly ops: {
      setSortList: (sortList: Sort) => void;
    }
  ) {}
}

export const sortTraitKey = createTraitKey<SortManager>('sort');
