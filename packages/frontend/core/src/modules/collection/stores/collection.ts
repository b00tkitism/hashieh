import type { Collection as LegacyCollectionInfo } from '@affine/env/filter';
import {
  Store,
  yjsGetPath,
  yjsObserve,
  yjsObserveDeep,
} from '@toeverything/infra';
import dayjs from 'dayjs';
import { isEqual } from 'lodash-es';
import { nanoid } from 'nanoid';
import {
  combineLatest,
  distinctUntilChanged,
  map,
  type Observable,
  switchMap,
} from 'rxjs';
import { Array as YArray } from 'yjs';

import type { FilterParams } from '../../collection-rules';
import type { WorkspaceService } from '../../workspace';

export interface CollectionInfo {
  id: string;
  name: string;
  rules: {
    filters: FilterParams[];
  };
  allowList: string[];
}

export class CollectionStore extends Store {
  constructor(private readonly workspaceService: WorkspaceService) {
    super();
  }

  private get rootYDoc() {
    return this.workspaceService.workspace.rootYDoc;
  }

  private get workspaceSettingYMap() {
    return this.rootYDoc.getMap('setting');
  }

  // Rules change independently of the name and the manually included
  // notes. Replacing the list item for a rule-only edit would create a
  // duplicate and hide concurrent edits made on another device.
  private get ruleChanges() {
    return this.rootYDoc.getMap<CollectionInfo['rules']>(
      'affine:collection-rules'
    );
  }

  watchCollectionDataReady() {
    return this.workspaceService.workspace.engine.doc
      .docState$(this.workspaceService.workspace.id)
      .pipe(
        map(docState => {
          return docState.ready;
        }),
        distinctUntilChanged()
      );
  }

  watchCollectionMetas() {
    return yjsGetPath(this.workspaceSettingYMap, 'collections').pipe(
      switchMap(yjsObserveDeep),
      map(yjs => {
        if (yjs instanceof YArray) {
          return yjs.map(v => {
            return {
              id: v.id as string,
              name: v.name as string,
              // for old code compatibility
              title: v.name as string,
            };
          });
        } else {
          return [];
        }
      })
    );
  }

  watchCollectionIds() {
    return yjsGetPath(this.workspaceSettingYMap, 'collections').pipe(
      switchMap(yjsObserve),
      map(yjs => {
        if (yjs instanceof YArray) {
          return yjs.map(v => {
            return v.id as string;
          });
        } else {
          return [];
        }
      })
    );
  }

  watchCollectionInfo(id: string): Observable<CollectionInfo | null> {
    return combineLatest([
      yjsGetPath(this.workspaceSettingYMap, 'collections').pipe(
        switchMap(yjsObserve)
      ),
      yjsObserve(this.ruleChanges).pipe(
        map(() => this.ruleChanges.get(id)),
        distinctUntilChanged()
      ),
    ]).pipe(
      // A single transaction may replace a list entry and its rules. Read
      // both from the current document whichever observer fired first.
      map(() => {
        const list = this.workspaceSettingYMap.get('collections');
        if (list instanceof YArray) {
          for (const row of list) {
            if (row?.id === id)
              return {
                row: row as LegacyCollectionInfo,
                rules: this.ruleChanges.get(id),
              };
          }
        }
        return null;
      }),
      distinctUntilChanged(
        (a, b) => a?.row === b?.row && a?.rules === b?.rules
      ),
      map(value => (value ? this.migrateCollectionInfo(value.row) : null))
    );
  }

  createCollection(info: Partial<Omit<CollectionInfo, 'id'>>) {
    const id = nanoid();
    let yArray = this.rootYDoc.getMap('setting').get('collections') as
      | YArray<any>
      | undefined;

    if (!(yArray instanceof YArray)) {
      // if collections list is not a YArray, create a new one
      yArray = new YArray<any>();
      this.rootYDoc.getMap('setting').set('collections', yArray);
    }

    yArray.push([
      {
        id: id,
        name: info.name ?? '',
        rules: info.rules ?? { filters: [] },
        allowList: info.allowList ?? [],
      },
    ]);

    return id;
  }

  deleteCollection(id: string) {
    const yArray = this.rootYDoc.getMap('setting').get('collections') as
      | YArray<any>
      | undefined;

    if (!(yArray instanceof YArray)) {
      throw new Error('Collections is not a YArray');
    }

    for (let i = 0; i < yArray.length; i++) {
      const collection = yArray.get(i);
      if (collection.id === id) {
        this.rootYDoc.transact(() => {
          yArray.delete(i);
          if (!yArray.toArray().some(row => row.id === id))
            this.ruleChanges.delete(id);
        });
        return;
      }
    }
  }

  /** Submit only changes made while this editor was open. A rule or
   * name edited by both people requires another look. Manual selections
   * can be combined one note at a time. */
  saveDraft(initial: CollectionInfo, draft: CollectionInfo) {
    const rows = this.workspaceSettingYMap.get('collections');
    if (initial.id !== draft.id || !(rows instanceof YArray)) return false;
    const stored = rows.toArray().find(row => row.id === initial.id);
    if (!stored) return false;
    const current = this.migrateCollectionInfo(stored);
    const patch: Partial<CollectionInfo> = {};
    if (initial.name !== draft.name && draft.name !== current.name) {
      if (initial.name !== current.name) return false;
      patch.name = draft.name;
    }
    if (
      !isEqual(initial.rules, draft.rules) &&
      !isEqual(current.rules, draft.rules)
    ) {
      if (!isEqual(initial.rules, current.rules)) return false;
      patch.rules = draft.rules;
    }
    const before = new Set(initial.allowList);
    const after = new Set(draft.allowList);
    const ids = new Set(current.allowList);
    for (const id of before) if (!after.has(id)) ids.delete(id);
    for (const id of after) if (!before.has(id)) ids.add(id);
    if (!isEqual([...ids], current.allowList)) patch.allowList = [...ids];
    if (Object.keys(patch).length) this.updateCollectionInfo(initial.id, patch);
    return true;
  }

  updateCollectionInfo(id: string, info: Partial<Omit<CollectionInfo, 'id'>>) {
    const yArray = this.rootYDoc.getMap('setting').get('collections') as
      | YArray<any>
      | undefined;

    if (!(yArray instanceof YArray)) {
      throw new Error('Collections is not a YArray');
    }

    let collectionIndex = 0;
    for (const collection of yArray) {
      if (collection.id === id) {
        this.rootYDoc.transact(() => {
          if (info.rules) this.ruleChanges.set(id, info.rules);
          if (info.name === undefined && info.allowList === undefined) return;
          yArray.delete(collectionIndex, 1);
          // Preserve all fields of a legacy record, including filters we
          // cannot convert. A name or selection edit must never erase them.
          yArray.insert(collectionIndex, [
            {
              ...collection,
              name: info.name ?? collection.name,
              allowList: info.allowList ?? collection.allowList,
              ...(info.rules ? { rules: info.rules } : {}),
            },
          ]);
        });

        return;
      }
      collectionIndex++;
    }
  }

  /** Stable source for each rule revision. A failed migration has no
   * editable revision, even if the native UI fell back to an empty list. */
  ruleSource(
    stored: LegacyCollectionInfo,
    rules: CollectionInfo['rules']
  ): object | undefined {
    if (!Array.isArray(rules?.filters)) return;
    if (this.ruleChanges.has(stored.id)) {
      return this.ruleChanges.get(stored.id) === rules ? rules : undefined;
    }
    if ('rules' in stored) return stored.rules === rules ? rules : undefined;
    const list = stored.filterList;
    if (list === undefined) return stored;
    if (Array.isArray(list) && list.length === rules.filters.length)
      return list;
    return;
  }

  migrateCollectionInfo(
    legacyCollectionInfo: LegacyCollectionInfo
  ): CollectionInfo {
    const changes = this.ruleChanges.get(legacyCollectionInfo.id);
    if ('rules' in legacyCollectionInfo && legacyCollectionInfo.rules) {
      const current = legacyCollectionInfo as CollectionInfo;
      return changes ? { ...current, rules: changes } : current;
    }
    return {
      id: legacyCollectionInfo.id,
      name: legacyCollectionInfo.name,
      rules: changes ?? {
        filters: legacyCollectionInfo.filterList
          ? this.migrateFilterList(legacyCollectionInfo.filterList)
          : [],
      },
      allowList: legacyCollectionInfo.allowList,
    };
  }

  migrateFilterList(
    filterList: LegacyCollectionInfo['filterList']
  ): FilterParams[] {
    try {
      return filterList.map(filter => {
        const leftValue = filter.left.name;
        const method = filter.funcName;
        const args = filter.args.filter(arg => !!arg).map(arg => arg.value);
        const arg0 = args[0];
        if (leftValue === 'Created' || leftValue === 'Updated') {
          const key = leftValue === 'Created' ? 'createdAt' : 'updatedAt';
          if (method === 'after' && typeof arg0 === 'number') {
            return {
              type: 'system',
              key,
              method: 'after',
              value: dayjs(arg0).format('YYYY-MM-DD'),
            };
          } else if (method === 'before' && typeof arg0 === 'number') {
            return {
              type: 'system',
              key,
              method: 'before',
              value: dayjs(arg0).format('YYYY-MM-DD'),
            };
          } else if (method === 'last' && typeof arg0 === 'number') {
            return {
              type: 'system',
              key,
              method: 'last',
              value: dayjs().subtract(arg0, 'day').format('YYYY-MM-DD'),
            };
          }
        } else if (leftValue === 'Is Favourited') {
          if (method === 'is') {
            const value = arg0 ? 'true' : 'false';
            return {
              type: 'system',
              key: 'favorite',
              method: 'is',
              value,
            };
          }
        } else if (leftValue === 'Tags') {
          if (method === 'is not empty') {
            return {
              type: 'system',
              key: 'tags',
              method: 'is-not-empty',
            };
          } else if (method === 'is empty') {
            return {
              type: 'system',
              key: 'tags',
              method: 'is-empty',
            };
          } else if (method === 'contains all' && Array.isArray(arg0)) {
            return {
              type: 'system',
              key: 'tags',
              method: 'include-all',
              value: arg0.join(','),
            };
          } else if (method === 'contains one of' && Array.isArray(arg0)) {
            return {
              type: 'system',
              key: 'tags',
              method: 'include-any-of',
              value: arg0.join(','),
            };
          } else if (
            method === 'does not contains all' &&
            Array.isArray(arg0)
          ) {
            return {
              type: 'system',
              key: 'tags',
              method: 'not-include-all',
              value: arg0.join(','),
            };
          } else if (
            method === 'does not contains one of' &&
            Array.isArray(arg0)
          ) {
            return {
              type: 'system',
              key: 'tags',
              method: 'not-include-any-of',
              value: arg0.join(','),
            };
          }
        } else if (leftValue === 'Is Public' && method === 'is') {
          return {
            type: 'system',
            key: 'shared',
            method: 'is',
            value: arg0 ? 'true' : 'false',
          };
        }

        return {
          type: 'unknown',
          key: 'unknown',
          method: 'unknown',
        };
      });
    } catch (err) {
      console.error('Failed to migrate filter list', err);
      return [];
    }
  }
}
