import {
  backoffRetry,
  effect,
  exhaustMapWithTrailing,
  fromPromise,
  LiveData,
  Service,
} from '@toeverything/infra';
import {
  combineLatest,
  exhaustMap,
  groupBy,
  map,
  mergeMap,
  Observable,
  Subject,
} from 'rxjs';

import type { WorkspaceService } from '../../workspace';
import type {
  DocPermissionActions,
  GuardStore,
  WorkspacePermissionActions,
} from '../stores/guard';
import type { WorkspacePermissionService } from './permission';

export class GuardService extends Service {
  constructor(
    private readonly guardStore: GuardStore,
    private readonly workspaceService: WorkspaceService,
    private readonly workspacePermissionService: WorkspacePermissionService
  ) {
    super();
  }

  private readonly workspacePermissions$ = new LiveData<
    Partial<Record<WorkspacePermissionActions, boolean>>
  >({});

  private readonly docPermissions$ = new LiveData<
    Record<string, Partial<Record<DocPermissionActions, boolean>> | false>
  >({});

  private lastRole: boolean | null = null;

  private readonly isAdmin$ = LiveData.computed(get => {
    const isOwner = get(this.workspacePermissionService.permission.isOwner$);
    const isAdmin = get(this.workspacePermissionService.permission.isAdmin$);
    if (isOwner === null && isAdmin === null) {
      return null;
    }
    return isOwner || isAdmin;
  });

  /**
   * Emits after an answer arrives from the server: the ID of the doc it is for,
   * or undefined for the workspace.
   */
  readonly answered$ = new Subject<string | undefined>();

  /**
   * Emits after the role of the user was fetched again, changed or not. The
   * known permissions may be out of date from then on.
   */
  readonly roleChecked$ = new Subject<void>();

  // Subscribe before anything else can, so that `can$` never combines the
  // new role with permissions from before it.
  private readonly roleSubscription = this.isAdmin$.subscribe(isAdmin => {
    const previous = this.lastRole;
    this.lastRole = isAdmin;
    if (previous && !isAdmin) {
      // These were loaded before the user became an admin.
      this.workspacePermissions$.next({});
      this.docPermissions$.next({});
    }
    if (previous !== null) {
      this.roleChecked$.next();
    }
  });

  /**
   * The last known answer, or undefined when there is none. Never asks the
   * server.
   */
  known<T extends WorkspacePermissionActions | DocPermissionActions>(
    action: T,
    ...args: T extends DocPermissionActions ? [string] : []
  ): boolean | undefined {
    const docId = args[0];
    return this.resolve(
      action,
      this.isAdmin$.value,
      docId
        ? this.docPermissions$.value[docId]
        : this.workspacePermissions$.value
    );
  }

  private resolve(
    action: string,
    isAdmin: boolean | null,
    permissions: Partial<Record<string, boolean>> | false | undefined
  ) {
    if (isAdmin) {
      return true;
    }
    return permissions === false ? false : permissions?.[action];
  }

  /**
   * @example
   * ```ts
   * guardService.can$('Workspace_Properties_Update');
   * guardService.can$('Doc_Update', docId);
   * ```
   *
   * @returns LiveData<boolean | undefined> the value is undefined if the permission is loading
   */
  can$<T extends WorkspacePermissionActions | DocPermissionActions>(
    action: T,
    ...args: T extends DocPermissionActions ? [string] : []
  ): LiveData<boolean | undefined> {
    const docId = args[0];
    return LiveData.from(
      new Observable(subscriber => {
        // null until the first value. LiveData keeps the value from an earlier
        // subscription, so the first one is always sent, even if undefined.
        let prev: boolean | undefined | null = null;
        let wasAdmin: boolean | null = null;

        const subscription = combineLatest([
          docId
            ? this.docPermissions$.pipe(map(permissions => permissions[docId]))
            : this.workspacePermissions$.asObservable(),
          this.isAdmin$,
        ]).subscribe(([permissions, isAdmin]) => {
          const demoted = wasAdmin === true && !isAdmin;
          wasAdmin = isAdmin;
          const current = this.resolve(action, isAdmin, permissions);
          if (current !== prev) {
            prev = current;
            subscriber.next(current);
          }
          // Nobody asked for these permissions while the user was an admin.
          if (demoted) {
            this.revalidateCan(action, ...args);
          }
        });

        return () => {
          subscription.unsubscribe();
        };
      }),
      undefined
    );
  }

  async can<T extends WorkspacePermissionActions | DocPermissionActions>(
    action: T,
    ...args: T extends DocPermissionActions ? [string] : []
  ): Promise<boolean> {
    const docId = args[0];

    if (this.isAdmin$.value === null) {
      await this.workspacePermissionService.permission.waitForRevalidation();
    }

    if (this.isAdmin$.value === true) {
      return true;
    }

    const permissions = await (docId
      ? this.loadDocPermission(docId)
      : this.loadWorkspacePermission());

    return permissions === false
      ? false
      : (permissions[action as keyof typeof permissions] ?? false);
  }

  revalidateCan<T extends WorkspacePermissionActions | DocPermissionActions>(
    _action: T,
    ...args: T extends DocPermissionActions ? [string] : []
  ) {
    // revalidate workspace permission if it's not initialized
    if (this.isAdmin$.value === null) {
      this.workspacePermissionService.permission.revalidate();
    }

    if (this.isAdmin$.value === true) {
      // if the user is admin, the permission is always true
      return;
    }

    const docId = args[0];
    // revalidate permission
    if (docId) {
      this.revalidateDocPermission(docId);
    } else {
      this.revalidateWorkspacePermission();
    }
  }

  private readonly revalidateWorkspacePermission = effect(
    exhaustMapWithTrailing(() =>
      fromPromise(() => this.loadWorkspacePermission()).pipe(
        backoffRetry({
          count: Infinity,
        })
      )
    )
  );

  private readonly revalidateDocPermission = effect(
    groupBy((docId: string) => docId),
    mergeMap(doc$ =>
      doc$.pipe(
        exhaustMap((docId: string) =>
          fromPromise(() => this.loadDocPermission(docId)).pipe(
            backoffRetry({
              count: Infinity,
            })
          )
        )
      )
    )
  );

  private readonly loadWorkspacePermission = async () => {
    if (this.workspaceService.workspace.flavour === 'local') {
      return {} as Record<WorkspacePermissionActions, boolean>;
    }
    if (this.workspaceService.workspace.openOptions.isSharedMode) {
      return {};
    }
    const permissions = await this.guardStore.getWorkspacePermissions();
    this.workspacePermissions$.next(permissions);
    this.answered$.next(undefined);
    return permissions;
  };

  private readonly loadDocPermission = async (docId: string) => {
    if (this.workspaceService.workspace.flavour === 'local') {
      return {} as Record<DocPermissionActions, boolean>;
    }
    if (this.workspaceService.workspace.openOptions.isSharedMode) {
      return {};
    }
    const permissions = await this.guardStore.getDocPermissions(docId);
    this.docPermissions$.next({
      ...this.docPermissions$.value,
      [docId]: permissions,
    });
    this.answered$.next(docId);
    return permissions;
  };

  override dispose() {
    this.roleSubscription.unsubscribe();
    this.answered$.complete();
    this.roleChecked$.complete();
    this.revalidateWorkspacePermission.unsubscribe();
    this.revalidateDocPermission.unsubscribe();
  }
}
