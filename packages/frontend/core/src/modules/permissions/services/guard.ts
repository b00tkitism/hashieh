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
  filter,
  groupBy,
  map,
  mergeMap,
  Observable,
  Subject,
  tap,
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
    Partial<Record<WorkspacePermissionActions, boolean>> | false
  >({});

  private readonly docPermissions$ = new LiveData<
    Record<string, Partial<Record<DocPermissionActions, boolean>> | false>
  >({});

  private lastRole: boolean | null = null;
  private lastAnswer?: { readonly rights: string | null };

  // Questions to the server are numbered, because replies can arrive in any
  // order. Undefined stands for the workspace.
  private asked = 0;
  private readonly answeredUpTo = new Map<string | undefined, number>();
  /** Up to this question, the answer can be from before a change. */
  private outdatedUpTo = 0;
  private readonly docOutdatedUpTo = new Map<string, number>();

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
   * Emits after the role of the user was fetched again. True if it changed, so
   * that the known permissions are out of date. False is common: the server
   * also announces every change of the storage in use this way.
   */
  readonly roleChecked$ = new Subject<boolean>();

  // Subscribe before anything else can, so that `can$` never combines the
  // new role with permissions from before it.
  private readonly roleSubscription = this.isAdmin$.subscribe(isAdmin => {
    const { answer } = this.workspacePermissionService.permission;
    const previous = this.lastRole;
    const previousAnswer = this.lastAnswer;
    this.lastRole = isAdmin;
    this.lastAnswer = answer;
    if (previous && !isAdmin) {
      // These were loaded before the user became an admin.
      this.workspacePermissions$.next({});
      this.docPermissions$.next({});
    }
    // The server said that the user is not in the workspace. Do not wait for
    // the answer about the workspace to say the same.
    const removed =
      answer?.rights === null && this.workspacePermissions$.value !== false;
    if (removed) {
      this.outdatedUpTo = this.asked;
      this.workspacePermissions$.next(false);
    }
    this.compareRole(isAdmin, previous, previousAnswer);
    if (removed) {
      this.answered$.next(undefined);
    }
  });

  private compareRole(
    isAdmin: boolean | null,
    previous: boolean | null,
    previousAnswer: { readonly rights: string | null } | undefined
  ) {
    const answer = this.lastAnswer;
    if (previous === null) {
      return;
    }
    if (
      isAdmin !== previous ||
      (previousAnswer && answer?.rights !== previousAnswer.rights)
    ) {
      this.outdatedUpTo = this.asked;
      this.roleChecked$.next(true);
    } else if (previousAnswer && answer !== previousAnswer) {
      // Not the first answer, nor the same one again. Replies on their way
      // stay valid: during uploads this happens more often than they arrive.
      this.roleChecked$.next(false);
    }
  }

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

  /**
   * Emits when the server reports that the rights to this one doc changed. Ask
   * again then. If the server does not tell this user, it is asked again after
   * every answer that allows reading the doc.
   */
  watchDoc(docId: string): Observable<unknown> {
    const readable$ = this.answered$.pipe(
      filter(id => id === docId && this.known('Doc_Read', docId) === true)
    );
    return this.guardStore.watchDocPermissions(docId, readable$).pipe(
      tap(() => {
        this.docOutdatedUpTo.set(docId, this.asked);
      })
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

  /**
   * Like `can`, but always asks the server, even for an admin. The saved role
   * can be out of date. Only for cloud workspaces.
   */
  async confirm<T extends WorkspacePermissionActions | DocPermissionActions>(
    action: T,
    ...args: T extends DocPermissionActions ? [string] : []
  ): Promise<boolean> {
    const docId = args[0];
    const permissions = await (docId
      ? this.loadDocPermission(docId)
      : this.loadWorkspacePermission());
    if (
      permissions !== false &&
      permissions[action as keyof typeof permissions]
    ) {
      return true;
    }
    if (this.isAdmin$.value) {
      const { permission } = this.workspacePermissionService;
      permission.revalidate();
      // It starts a moment later, so waitForRevalidation would return at once.
      await permission.isRevalidating$.waitFor(running => running);
      await permission.isRevalidating$.waitFor(running => !running);
      if (!this.isAdmin$.value) {
        // The answer was dropped together with the role.
        return this.confirm(action, ...args);
      }
    }
    return false;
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
    return await this.ask(
      undefined,
      () => this.guardStore.getWorkspacePermissions(),
      () => this.workspacePermissions$.value,
      permissions => {
        const returned = !this.workspacePermissions$.value && permissions;
        if (this.workspacePermissions$.value && !permissions) {
          // Replies about docs on their way can be from before the removal.
          this.outdatedUpTo = this.asked;
        }
        this.workspacePermissions$.next(permissions);
        if (returned) {
          // Added again. Nothing was announced to someone outside.
          this.workspacePermissionService.permission.revalidate();
        }
      }
    );
  };

  private readonly loadDocPermission = async (docId: string) => {
    if (this.workspaceService.workspace.flavour === 'local') {
      return {} as Record<DocPermissionActions, boolean>;
    }
    if (this.workspaceService.workspace.openOptions.isSharedMode) {
      return {};
    }
    return await this.ask(
      docId,
      () => this.guardStore.getDocPermissions(docId),
      () => this.docPermissions$.value[docId],
      permissions =>
        this.docPermissions$.next({
          ...this.docPermissions$.value,
          [docId]: permissions,
        })
    );
  };

  /** Keep the answer to the latest question, and none from before a change. */
  private async ask<T>(
    docId: string | undefined,
    send: () => Promise<T>,
    current: () => T,
    save: (answer: T) => void
  ): Promise<T> {
    while (true) {
      const question = ++this.asked;
      const answer = await send();
      const outdatedUpTo = Math.max(
        this.outdatedUpTo,
        docId === undefined ? 0 : (this.docOutdatedUpTo.get(docId) ?? 0)
      );
      if (question <= outdatedUpTo) {
        continue;
      }
      if (question < (this.answeredUpTo.get(docId) ?? 0)) {
        return current();
      }
      this.answeredUpTo.set(docId, question);
      save(answer);
      this.answered$.next(docId);
      return answer;
    }
  }

  override dispose() {
    this.roleSubscription.unsubscribe();
    this.answered$.complete();
    this.roleChecked$.complete();
    this.revalidateWorkspacePermission.unsubscribe();
    this.revalidateDocPermission.unsubscribe();
  }
}
