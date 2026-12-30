import { UserFriendlyError } from '@affine/error';
import {
  type GetDocRolePermissionsQuery,
  getDocRolePermissionsQuery,
} from '@affine/graphql';
import { Store } from '@toeverything/infra';
import { EMPTY, filter, merge, type Observable, retry } from 'rxjs';

import type { WorkspaceServerService } from '../../cloud';
import type { WorkspaceService } from '../../workspace';
import { isWorkspaceRefusal } from '../errors';

export type WorkspacePermissionActions = string;

export type DocPermissionActions = keyof Omit<
  GetDocRolePermissionsQuery['workspace']['doc']['permissions'],
  '__typename'
>;

export class GuardStore extends Store {
  constructor(
    private readonly workspaceService: WorkspaceService,
    private readonly workspaceServerService: WorkspaceServerService
  ) {
    super();
  }

  /** False if the user is not in the workspace. */
  async getWorkspacePermissions(): Promise<
    Record<WorkspacePermissionActions, boolean> | false
  > {
    if (!this.workspaceServerService.server) {
      throw new Error('No server');
    }
    try {
      const { access } =
        await this.workspaceServerService.server.realtime.request(
          'workspace.access.get',
          { workspaceId: this.workspaceService.workspace.id },
          { timeoutMs: 10000 }
        );
      return access.permissions as Record<WorkspacePermissionActions, boolean>;
    } catch (error) {
      if (isWorkspaceRefusal(error)) {
        return false;
      }
      throw error;
    }
  }

  async getDocPermissions(
    docId: string
  ): Promise<Record<DocPermissionActions, boolean> | false> {
    if (!this.workspaceServerService.server) {
      throw new Error('No server');
    }
    try {
      const data = await this.workspaceServerService.server.gql({
        query: getDocRolePermissionsQuery,
        variables: {
          workspaceId: this.workspaceService.workspace.id,
          docId,
        },
      });
      return data.workspace.doc.permissions;
    } catch (error) {
      if (
        UserFriendlyError.fromAny(error).is('DOC_ACTION_DENIED') ||
        isWorkspaceRefusal(error)
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Emits when someone changes who may use this one doc. The server only tells
   * users who can read it, and about grants only those who may see them. Never
   * fails, but tries again what the server refused whenever `retry$` emits.
   */
  watchDocPermissions(
    docId: string,
    retry$: Observable<unknown>
  ): Observable<unknown> {
    const { server } = this.workspaceServerService;
    if (!server) {
      return EMPTY;
    }
    const input = { workspaceId: this.workspaceService.workspace.id, docId };
    const topics = ['doc.grants.changed', 'doc.share-state.changed'] as const;
    return merge(
      ...topics.map(topic =>
        server.realtime
          .subscribe(topic, input)
          .pipe(retry({ delay: () => retry$ }))
      )
    ).pipe(filter(event => !('type' in event)));
  }
}
