import { Framework, LiveData, Service } from '@toeverything/infra';
import { BehaviorSubject, of } from 'rxjs';
import { describe, expect, test } from 'vitest';

import type { DocsService } from '../../doc';
import type { TagService } from '../../tag';
import { TagsFilterProvider } from '../impls/filters/tags';
import { FilterProvider } from '../provider';
import { CollectionRulesService } from '../services/collection-rules';
import type { FilterParams } from '../types';

const filter = {
  type: 'system',
  key: 'tags',
  method: 'include-all',
  value: 'tag',
};

describe('collection membership', () => {
  test('immediate membership drops a match before the next list render and excludes empty journals', () => {
    const matches = new BehaviorSubject(new Set(['first']));
    class Rules extends Service implements FilterProvider {
      filter$(params: FilterParams) {
        if (params.key === 'tags') return matches;
        return of(
          new Set(
            params.key === 'empty-journal'
              ? ['first', 'manual']
              : ['first', 'manual', 'empty']
          )
        );
      }
    }
    const framework = new Framework();
    framework
      .service(CollectionRulesService)
      .impl(FilterProvider('system'), Rules);
    const service = framework.provider().get(CollectionRulesService);
    const rows: string[][] = [],
      displays: string[][] = [];
    const subscribe = (instant: boolean, output: string[][]) =>
      service
        .watchCollection([filter], ['manual', 'empty'], instant)
        .subscribe(({ groups }) =>
          output.push(groups.flatMap(group => group.items))
        );
    const full = subscribe(true, rows),
      list = subscribe(false, displays);
    try {
      expect(rows).toEqual([['first', 'manual']]);
      matches.next(new Set());
      expect(rows).toEqual([['first', 'manual'], ['manual']]);
      expect(displays).toEqual([['first', 'manual']]);
    } finally {
      full.unsubscribe();
      list.unsubscribe();
    }
  });

  for (const method of ['include-all', 'include-any-of']) {
    test(
      method + ' emits empty membership when the only tag disappears',
      () => {
        const pageIds$ = new LiveData(['first']);
        const found = new BehaviorSubject<
          { pageIds$: typeof pageIds$ } | undefined
        >({ pageIds$ });
        const tags = {
          tagList: { tagByTagId$: () => found },
        } as unknown as TagService;
        const framework = new Framework();
        framework.service(
          TagsFilterProvider,
          () => new TagsFilterProvider(tags, {} as DocsService)
        );
        const rows: string[][] = [];
        const sub = framework
          .provider()
          .get(TagsFilterProvider)
          .filter$({ ...filter, method })
          .subscribe(value => rows.push([...value]));
        try {
          expect(rows).toEqual([['first']]);
          found.next(undefined);
          expect(rows).toEqual([['first'], []]);
        } finally {
          sub.unsubscribe();
        }
      }
    );
  }
});
