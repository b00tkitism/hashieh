import { DocsService } from '@affine/core/modules/doc';
import type { WorkspacePropertyService } from '@affine/core/modules/workspace-property';
import {
  isTypedProperty,
  propertyChoices,
  typedRuleMatcher,
} from '@affine/core/modules/workspace-property/typed';
import { Service } from '@toeverything/infra';
import { map, type Observable, switchMap } from 'rxjs';

import { FilterProvider } from '../../provider';
import type { FilterParams } from '../../types';

export class PropertyFilterProvider extends Service implements FilterProvider {
  constructor(
    private readonly workspacePropertyService: WorkspacePropertyService
  ) {
    super();
  }

  filter$(params: FilterParams): Observable<Set<string>> {
    const property$ = this.workspacePropertyService.propertyInfo$(params.key);

    return property$.pipe(
      switchMap(property => {
        if (!property) {
          throw new Error('Unknown property');
        }
        const type = property.type;
        if (isTypedProperty(type)) {
          const matches = typedRuleMatcher(
            type,
            params,
            propertyChoices(property)
          );
          return this.framework
            .get(DocsService)
            .propertyValues$('custom:' + params.key)
            .pipe(
              map(values => {
                const result = new Set<string>();
                for (const [id, value] of values)
                  if (matches(value)) result.add(id);
                return result;
              })
            );
        }
        const provider = this.framework.getOptional(
          FilterProvider('property:' + type)
        );
        if (!provider) {
          throw new Error(`Unsupported property type: ${type}`);
        }
        return provider.filter$(params);
      })
    );
  }
}
