import { DebugLogger } from '@affine/debug';
import type { RemovedDataState } from '@affine/nbstore/worker/client';
import type { ResourceController } from '@blocksuite/affine/components/resource';
import type { BlockComponent } from '@blocksuite/affine/std';
import { LiveData, Service } from '@toeverything/infra';

import type { NbstoreService } from '../storage';
import type { Workspace } from '../workspace';
import type { WorkspaceRepositoryService } from '../workspace/services/repo';
import {
  findRemovedLocalWorkspaces,
  listLocalWorkspaces,
  setLocalWorkspaceIds,
} from '../workspace-engine/impls/local';

const logger = new DebugLogger('affine:removed-notes');

type WithFile = BlockComponent & { resourceController: ResourceController };

/**
 * The browser has removed the notes from this device while they are open here.
 * This page keeps them until the user has answered `RemovedNotesNotice`.
 */
export class RemovedNotesService extends Service {
  readonly state$ = new LiveData<RemovedDataState>(null);

  private removed: string[] = [];
  private readonly kept: { obj: Workspace; release: () => void }[] = [];

  constructor(
    private readonly nbstoreService: NbstoreService,
    private readonly repository: WorkspaceRepositoryService
  ) {
    super();
    const { removedData } = nbstoreService;
    if (!removedData) return;
    removedData.start(() => this.storeFiles());
    const subscription = removedData.state$.subscribe(state => {
      this.update(state);
      this.state$.next(state);
    });
    window.addEventListener('pagehide', this.unlist);
    this.disposables.push(() => {
      window.removeEventListener('pagehide', this.unlist);
      subscription.unsubscribe();
      this.update(null);
    });
  }

  answer(answer: 'keep' | 'reload') {
    // Without other unsaved work, the page is gone before a second click.
    if (this.state$.value === 'reload') location.reload();
    else {
      this.nbstoreService.removedData
        ?.answer(answer)
        .catch(error => logger.error('Failed to answer', error));
    }
  }

  private update(state: RemovedDataState) {
    if (state === null) {
      this.kept.splice(0).forEach(({ release }) => release());
    } else if (!this.kept.length) {
      // They would close when the user goes to another workspace.
      const { pool } = this.repository;
      for (const key of pool.objects.keys()) {
        const ref = pool.get(key);
        if (ref) this.kept.push(ref);
      }
    }
    if (state === 'asking' || state === 'keep') {
      window.addEventListener('beforeunload', this.warn);
    } else {
      window.removeEventListener('beforeunload', this.warn);
    }
    if (state === 'asking') {
      findRemovedLocalWorkspaces()
        .then(ids => (this.removed = ids))
        .catch(error => logger.error('Failed to look for notes', error));
    }
    if (state === 'keep') {
      listLocalWorkspaces(
        this.kept
          .filter(({ obj }) => obj.flavour === 'local')
          .map(({ obj }) => obj.id)
      );
    }
    if (state === 'reload') location.reload();
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  /** Who leaves without keeping the notes must not come back to nothing. */
  private readonly unlist = () => {
    if (this.state$.value === 'asking' || this.state$.value === 'reload') {
      setLocalWorkspaceIds(ids => ids.filter(id => !this.removed.includes(id)));
    }
  };

  /** Images and other files that the open notes show. */
  private async storeFiles() {
    const blocks = document.querySelectorAll<WithFile>(
      'affine-image, affine-edgeless-image, affine-attachment, affine-edgeless-attachment'
    );
    await Promise.all(
      [...blocks].map(async ({ resourceController, store }) => {
        const id = resourceController?.blobId$.peek();
        const url = resourceController?.blobUrl$.peek();
        if (!id || !url) return;
        const file = await fetch(url);
        await store.blobSync.set(id, await file.blob());
      })
    );
  }
}
