import type { AIDraftSource } from '@affine/core/modules/ai-button/services/ai-draft-context';
import type { CollectionService } from '@affine/core/modules/collection';
import type { DocsService } from '@affine/core/modules/doc';
import type { GuardService } from '@affine/core/modules/permissions';
import type { TagService } from '@affine/core/modules/tag';
import type { LiveData } from '@toeverything/infra';

export type AILibrarySource = {
  kind: Exclude<AIDraftSource['kind'], 'file'>;
  id: string;
};

/**
 * Tells whether a selected source still exists and can be read. Something is
 * only called missing once the workspace list is loaded, so opening the app
 * offline or slowly does not mark everything unavailable.
 */
export function createSourceAvailability({
  docsService,
  tagService,
  collectionService,
  guardService,
}: {
  docsService: DocsService;
  tagService: TagService;
  collectionService: CollectionService;
  guardService: GuardService;
}) {
  const exists = async (
    find: () => boolean,
    ready$: LiveData<boolean>,
    signal: AbortSignal
  ) => {
    if (find()) return true;
    if (!ready$.value) await ready$.waitFor(ready => ready, signal);
    signal.throwIfAborted();
    return find();
  };
  return async (
    { kind, id }: AILibrarySource,
    signal: AbortSignal
  ): Promise<boolean> => {
    signal.throwIfAborted();
    const { isReady$ } = docsService.list;
    switch (kind) {
      case 'tag':
        return exists(
          () => tagService.tagList.tags$.value.some(tag => tag.id === id),
          isReady$,
          signal
        );
      case 'collection':
        return exists(
          () =>
            collectionService.collectionMetas$.value.some(
              collection => collection.id === id
            ),
          collectionService.collectionDataReady$,
          signal
        );
      case 'doc': {
        const find = () => docsService.list.doc$(id).value;
        if (!(await exists(() => !!find(), isReady$, signal))) return false;
        if (find()?.trash$.value) return false;
        const readable = await guardService.can('Doc_Read', id);
        // It can be deleted while the server answers.
        const doc = find();
        return readable && !!doc && !doc.trash$.value;
      }
    }
  };
}
