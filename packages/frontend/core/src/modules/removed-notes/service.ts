import { DebugLogger } from '@affine/debug';
import { IndexedDBDocStorage } from '@affine/nbstore/idb';
import {
  RemovedDataClient,
  type RemovedDataState,
} from '@affine/nbstore/worker/client';
import type { ResourceController } from '@blocksuite/affine/components/resource';
import type { BlockComponent } from '@blocksuite/affine/std';
import { LiveData, OnEvent, Service } from '@toeverything/infra';

import { reloadApp } from '../../bootstrap/app-leave';
import { ApplicationStarted } from '../lifecycle';
import type { Workspace } from '../workspace';
import type { WorkspaceListService } from '../workspace/services/list';
import type { WorkspaceRepositoryService } from '../workspace/services/repo';
import {
  getLocalWorkspaceIds,
  setLocalWorkspaceIds,
} from '../workspace-engine/impls/local';

const logger = new DebugLogger('affine:removed-notes');

/** Local workspaces that may have no notes any more. The next page looks. */
const suspectsKey = 'affine-removed-notes';

function getSuspects(): string[] {
  try {
    return JSON.parse(localStorage.getItem(suspectsKey) ?? '[]');
  } catch {
    return [];
  }
}

function setSuspects(ids: Iterable<string>) {
  try {
    const all = [...new Set(ids)];
    if (all.length) localStorage.setItem(suspectsKey, JSON.stringify(all));
    else localStorage.removeItem(suspectsKey);
  } catch (error) {
    logger.error('Failed to note removed notes', error);
  }
}

async function findWorkspacesWithNotes(ids: string[]) {
  const databases = await indexedDB.databases();
  const names = new Set(databases.map(({ name }) => name));
  // Old workspaces share one database until they are opened.
  if (names.has('affine-local')) return new Set(ids);
  const found = new Set<string>();
  for (const id of ids) {
    if (!names.has(`local:workspace:${id}`)) continue;
    const storage = new IndexedDBDocStorage({
      id,
      flavour: 'local',
      type: 'workspace',
      readonlyMode: true,
    });
    storage.connection.connect();
    try {
      await storage.connection.waitForConnected();
      if (await storage.getDoc(id)) found.add(id);
    } finally {
      storage.connection.disconnect();
    }
  }
  return found;
}

type WithFile = BlockComponent & { resourceController: ResourceController };

/**
 * The browser has removed the notes from this device while they are open here.
 * This page keeps them until the user has answered `RemovedNotesNotice`.
 */
@OnEvent(ApplicationStarted, e => e.start)
export class RemovedNotesService extends Service {
  readonly state$ = new LiveData<RemovedDataState>(null);

  private readonly kept: { obj: Workspace; release: () => void }[] = [];

  constructor(
    private readonly repository: WorkspaceRepositoryService,
    private readonly workspaceList: WorkspaceListService
  ) {
    super();
  }

  start() {
    const removedData = RemovedDataClient.current;
    // Only a browser removes notes. The apps keep them in files.
    if (!removedData || !(BUILD_CONFIG.isWeb || BUILD_CONFIG.isMobileWeb)) {
      return;
    }
    removedData.start(() => this.storeFiles());
    const subscription = removedData.state$.subscribe(state => {
      this.update(state);
      this.state$.next(state);
    });
    window.addEventListener('storage', this.list);
    this.unlistRemoved().catch(error =>
      logger.error('Failed to look for notes', error)
    );
    this.disposables.push(() => {
      window.removeEventListener('storage', this.list);
      subscription.unsubscribe();
      this.update(null);
    });
  }

  answer(answer: 'keep' | 'reload') {
    // Without other unsaved work, the page is gone before a second click.
    if (this.state$.value === 'reload') reloadApp();
    else {
      RemovedDataClient.current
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
      setSuspects([...getSuspects(), ...getLocalWorkspaceIds()]);
    }
    if (state === 'keep') {
      this.list();
      this.workspaceList.list.revalidate();
    }
    if (state === 'reload') reloadApp();
  }

  private readonly warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };

  /**
   * Who left without keeping the notes must not come back to nothing. A page
   * that leaves cannot know whether another tab keeps them, so the next one
   * asks the database.
   */
  private async unlistRemoved() {
    const suspects = getSuspects();
    if (!suspects.length) return;
    const found = await findWorkspacesWithNotes(suspects);
    // Another tab that still has them lists them again, and suspects them.
    const removed = getLocalWorkspaceIds().filter(
      id => suspects.includes(id) && !found.has(id)
    );
    setSuspects(getSuspects().filter(id => !suspects.includes(id)));
    if (!removed.length) return;
    setLocalWorkspaceIds(ids => ids.filter(id => !removed.includes(id)));
    // It may have stored them, and closed or forgotten them, in the meantime.
    const again = await findWorkspacesWithNotes(removed);
    if (again.size) setLocalWorkspaceIds(ids => [...ids, ...again]);
    if (this.state$.value === 'keep') this.list();
    this.workspaceList.list.revalidate();
  }

  /**
   * What is open here stays in the list of workspaces, although that was
   * removed too, or another tab has left without an answer. It would close.
   */
  private readonly list = () => {
    if (this.state$.value === 'reload') return;
    const listed = new Set(getLocalWorkspaceIds());
    const missing = this.kept
      .filter(({ obj }) => obj.flavour === 'local' && !listed.has(obj.id))
      .map(({ obj }) => obj.id);
    if (!missing.length) return;
    setSuspects([...getSuspects(), ...missing]);
    setLocalWorkspaceIds([...listed, ...missing]);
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
