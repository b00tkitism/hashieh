import type { WorkspacePeopleQuery } from '@affine/realtime';
import { Store } from '@toeverything/infra';
import { throwError } from 'rxjs';

import type { WorkspaceServerService } from '../../cloud';
import { mapWorkspaceMemberSnapshot } from './realtime-mappers';

export class MemberSearchStore extends Store {
  constructor(private readonly workspaceServerService: WorkspaceServerService) {
    super();
  }

  /** Scoped name-only search for pickers that must exclude invitations,
   * contact details and disabled accounts. No shared mutable query state. */
  async active(
    workspaceId: string,
    query: WorkspacePeopleQuery,
    signal: AbortSignal
  ) {
    const server = this.workspaceServerService.server;
    if (!server) throw new Error('No Server');
    return server.realtime.request(
      'workspace.people.get',
      { workspaceId, ...query },
      { signal, timeoutMs: 10000 }
    );
  }

  async getMembersByEmailOrName(
    workspaceId: string,
    query?: string,
    skip?: number,
    take?: number,
    signal?: AbortSignal
  ) {
    if (!this.workspaceServerService.server) {
      throw new Error('No Server');
    }
    return await this.workspaceServerService.server.realtime
      .request(
        'workspace.members.get',
        { workspaceId, skip, take, query },
        { signal, timeoutMs: 10000 }
      )
      .then(data => ({
        ...data,
        members: data.members.map(mapWorkspaceMemberSnapshot),
      }));
  }

  subscribeMembers(workspaceId: string) {
    if (!this.workspaceServerService.server) {
      return throwError(() => new Error('No Server'));
    }
    return this.workspaceServerService.server.realtime.subscribe(
      'workspace.members.changed',
      {
        workspaceId,
      }
    );
  }
}
