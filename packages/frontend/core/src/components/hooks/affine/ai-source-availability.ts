import type { AIDraftSource } from '@affine/core/modules/ai-button/services/ai-draft-context';
import type { CollectionService } from '@affine/core/modules/collection';
import type { DocsService } from '@affine/core/modules/doc';
import type { GuardService } from '@affine/core/modules/permissions';
import type { TagService } from '@affine/core/modules/tag';
import { UserFriendlyError } from '@affine/error';
import type { LiveData } from '@toeverything/infra';

export type AILibrarySource = {
  kind: Exclude<AIDraftSource['kind'], 'file'>;
  id: string;
};

/** Undefined means that this is not known yet. */
export type AILibraryEntry = { name: string } | 'missing' | undefined;

/** Finds a source among what is already loaded. Never waits or asks a server. */
export function createSourceLookup({
  docsService,
  tagService,
  collectionService,
  getDocTitle,
}: {
  docsService: DocsService;
  tagService: TagService;
  collectionService: CollectionService;
  getDocTitle: (docId: string) => string;
}) {
  return ({ kind, id }: AILibrarySource): AILibraryEntry => {
    if (kind === 'doc') {
      const doc = docsService.list.doc$(id).value;
      if (doc) return doc.trash$.value ? 'missing' : { name: getDocTitle(id) };
    } else {
      const entries =
        kind === 'tag'
          ? tagService.tagList.tagMetas$.value
          : collectionService.collectionMetas$.value;
      const entry = entries.find(entry => entry.id === id);
      if (entry) return { name: entry.name };
    }
    const ready$ =
      kind === 'collection'
        ? collectionService.collectionDataReady$
        : docsService.list.isReady$;
    return ready$.value ? 'missing' : undefined;
  };
}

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
  const canRead = async (docId: string, cached: boolean) => {
    if (cached && guardService.can$('Doc_Read', docId).value) return true;
    try {
      return await guardService.can('Doc_Read', docId);
    } catch (error) {
      // The server checks access first. A document that is only on this device
      // is uploaded before the message is sent.
      if (UserFriendlyError.fromAny(error).is('DOC_NOT_FOUND')) return true;
      throw error;
    }
  };
  return async (
    { kind, id }: AILibrarySource,
    signal: AbortSignal,
    /** Accepts a permission that was granted earlier instead of asking again. */
    { cached = false }: { cached?: boolean } = {}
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
        const readable = await canRead(id, cached);
        // It can be deleted while the server answers.
        const doc = find();
        return readable && !!doc && !doc.trash$.value;
      }
    }
  };
}
