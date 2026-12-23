import {
  backoffRetry,
  effect,
  Entity,
  exhaustMapWithTrailing,
  fromPromise,
  LiveData,
  onComplete,
  onStart,
} from '@toeverything/infra';
import type { Subscription } from 'rxjs';
import { tap } from 'rxjs';

import type { WorkspaceService } from '../../workspace';
import { isWorkspaceRefusal } from '../errors';
import type { WorkspacePermissionStore } from '../stores/permission';

const firstRetry = 1000;
const slowestRetry = 30_000;

export class WorkspacePermission extends Entity {
  private readonly cache$ = LiveData.from(
    this.store.watchWorkspacePermissionCache(),
    undefined
  );
  isOwner$ = this.cache$.map(cache => cache?.isOwner ?? null);
  isAdmin$ = this.cache$.map(cache => cache?.isAdmin ?? null);
  isOwnerOrAdmin$ = this.cache$.map(
    cache => (cache?.isOwner ?? null) || (cache?.isAdmin ?? null)
  );
  isTeam$ = this.cache$.map(cache => cache?.isTeam ?? null);
  isRevalidating$ = new LiveData(false);
  /**
   * What the server said last about the user in this workspace, as text to
   * compare, or null if the user is not in it. Every answer is a new object.
   * Undefined until the first one.
   */
  answer?: { readonly rights: string | null };
  private subscription?: Subscription;
  private retryIn = firstRetry;
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly store: WorkspacePermissionStore
  ) {
    super();
    if (
      this.workspaceService.workspace.flavour !== 'local' &&
      !this.workspaceService.workspace.openOptions.isSharedMode
    ) {
      this.listen();
    }
  }

  // The first event says that the subscription is ready, also after the
  // connection was lost. A change can have been missed until then.
  private readonly listen = () => {
    this.retryTimer = undefined;
    this.subscription = this.store
      .subscribeWorkspaceAccess(this.workspaceService.workspace.id)
      .subscribe({
        next: () => {
          this.retryIn = firstRetry;
          this.revalidate();
        },
        error: error => {
          if (isWorkspaceRefusal(error)) {
            // Listens again once the server says that the user is a member.
            this.revalidate();
          } else {
            this.listenLater();
          }
        },
      });
  };

  private listenLater() {
    if (this.retryTimer === undefined) {
      this.retryTimer = setTimeout(this.listen, this.retryIn);
      this.retryIn = Math.min(this.retryIn * 2, slowestRetry);
    }
  }

  revalidate = effect(
    exhaustMapWithTrailing(() => {
      return fromPromise(async signal => {
        if (
          this.workspaceService.workspace.flavour !== 'local' &&
          !this.workspaceService.workspace.openOptions.isSharedMode
        ) {
          const info = await this.store
            .fetchWorkspaceInfo(this.workspaceService.workspace.id, signal)
            .catch(error => {
              if (isWorkspaceRefusal(error)) return null;
              throw error;
            });
          if (!info) {
            // A removed owner or admin must not keep the role.
            const isTeam = this.isTeam$.value ?? false;
            return { isOwner: false, isAdmin: false, isTeam, rights: null };
          }

          const isOwner = info.workspace.permissions.Workspace_Delete;
          return {
            isOwner,
            isAdmin:
              !isOwner && info.workspace.permissions.Workspace_Settings_Update,
            isTeam: info.workspace.team,
            rights: JSON.stringify(info.workspace),
          };
        } else {
          return {
            isOwner: true,
            isAdmin: false,
            isTeam: false,
            rights: 'local',
          };
        }
      }).pipe(
        backoffRetry({
          count: Infinity,
        }),
        tap(({ isOwner, isAdmin, isTeam, rights }) => {
          this.answer = { rights };
          if (rights && this.subscription?.closed) {
            this.listenLater();
          }
          this.store.setWorkspacePermissionCache({
            isOwner,
            isAdmin,
            isTeam,
          });
        }),
        onStart(() => this.isRevalidating$.setValue(true)),
        onComplete(() => this.isRevalidating$.setValue(false))
      );
    })
  );

  async waitForRevalidation(signal?: AbortSignal) {
    this.revalidate();
    await this.isRevalidating$.waitFor(
      isRevalidating => !isRevalidating,
      signal
    );
  }

  override dispose(): void {
    this.revalidate.unsubscribe();
    clearTimeout(this.retryTimer);
    this.subscription?.unsubscribe();
  }
}
