import type { DirectGrantChange, DocumentGrantReview } from '@affine/realtime';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import {
  BadRequest,
  DocActionDenied,
  DocNotFound,
  EventBus,
  SpaceAccessDenied,
} from '../../base';
import { isOrdinaryWorkspaceDoc } from '../../native';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime/registry';
import { id, reviewedNote, sharedTitle, target } from './reviewed-note';

const grant = z.enum(['reader', 'commenter', 'editor', 'manager']);
const role = z.enum([
  'none',
  'external',
  'reader',
  'commenter',
  'editor',
  'manager',
  'owner',
]);
const rights = z
  .object({ role, allowed: z.array(z.string().max(96)).max(64) })
  .strict();
const person = z
  .object({
    id,
    name: z.string().max(4096),
    member: z.boolean(),
    available: z.boolean(),
    direct: role.nullable(),
    effective: rights,
  })
  .strict();
const page = target
  .extend({
    accountId: id,
    defaults: z
      .object({
        workspace: role,
        note: role.nullable(),
        member: rights,
        public: rights,
      })
      .strict(),
    items: z.array(person).max(50),
    nextAfter: id.nullable(),
  })
  .strict();
const proposed = {
  action: z.enum(['grant', 'change', 'revoke']),
  role: grant.nullable(),
};
const change = z.object({ ...proposed, targetUserId: id }).strict();
const nativeReview = reviewedNote
  .extend({
    ...proposed,
    target: person,
    proposed: rights,
    ifReactivated: rights.nullable(),
  })
  .strict();
const reviewSchema = nativeReview.extend({ connectionId: id }).strict();
const committed = target
  .extend({
    targetUserId: id,
    previousRole: role.nullable(),
    role: grant.nullable(),
  })
  .strict();

@Injectable()
export class DocumentAccessRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly events: EventBus,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'doc.access.list',
      input: target
        .extend({
          after: id.optional(),
          limit: z.number().int().min(1).max(50),
        })
        .strict(),
      handle: async ({ id: actorUserId }, input) => {
        const { workspaceId, docId } = input;
        await this.access(actorUserId, workspaceId, docId, false);
        try {
          const result = await this.runtime.executeDomainCommandV1({
            command: 'read_document_access',
            actorUserId,
            ...input,
          });
          return page.parse(result);
        } catch (error) {
          const code = backendRuntimeErrorCode(error);
          if (code === 'domain_permission_denied')
            throw new DocActionDenied({
              action: 'Doc.Users.Read',
              spaceId: workspaceId,
              docId,
            });
          if (code === 'doc_revision_conflict')
            throw new DocNotFound({ spaceId: workspaceId, docId });
          throw error;
        }
      },
    });
    this.registry?.registerRequest({
      name: 'doc.grant.review',
      input: target.extend({ change }).strict(),
      handle: async ({ id }, { workspaceId, docId, change }, context) => {
        if (
          !context?.connectionId ||
          (change.action === 'revoke') !== (change.role === null)
        )
          throw new BadRequest('Invalid document grant request');
        const result = await this.execute(id, workspaceId, docId, change);
        if (!result) return { review: null, sharedTitle: null };
        return {
          review: {
            ...nativeReview.parse(result.review),
            connectionId: context.connectionId,
          },
          sharedTitle: sharedTitle.parse(result.sharedTitle),
        };
      },
    });
    this.registry?.registerRequest({
      name: 'doc.grant.apply',
      input: z.object({ review: reviewSchema }).strict(),
      handle: async ({ id: accountId }, { review }, context) => {
        if (accountId !== review.accountId)
          throw new BadRequest('Invalid document grant request');
        const { connectionId, ...expected } = review;
        if (connectionId !== context?.connectionId) return { stale: true };
        const { workspaceId, docId, action, role, target } = expected;
        const result = await this.execute(
          accountId,
          workspaceId,
          docId,
          { action, role, targetUserId: target.id },
          expected
        );
        if (!result) return { stale: true };
        this.events.emit('doc.grants.changed', { workspaceId, docId });
        return { stale: false, accountId, ...committed.parse(result) };
      },
    });
  }

  private async access(
    actor: string,
    workspaceId: string,
    docId: string,
    manage: boolean
  ) {
    const access = this.ac.user(actor);
    const workspace = access.workspace(workspaceId);
    await workspace.assert('Workspace.Sync');
    await workspace.assert('Workspace.Users.Read');
    if (!isOrdinaryWorkspaceDoc(workspaceId, docId))
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    const doc = access.doc(workspaceId, docId);
    await doc.assert('Doc.Read');
    await doc.assert('Doc.Users.Read');
    if (manage) await doc.assert('Doc.Users.Manage');
  }

  private async execute(
    actorUserId: string,
    workspaceId: string,
    docId: string,
    change: DirectGrantChange,
    expected?: Omit<DocumentGrantReview, 'connectionId'>
  ) {
    await this.access(actorUserId, workspaceId, docId, true);
    try {
      return await this.runtime.executeDomainCommandV1({
        command: 'reviewed_document_grant',
        actorUserId,
        workspaceId,
        docId,
        change,
        expected,
      });
    } catch (error) {
      const code = backendRuntimeErrorCode(error);
      if (code === 'doc_revision_conflict') return null;
      if (
        code === 'domain_permission_denied' ||
        code === 'workspace_not_found' ||
        code === 'workspace_readonly' ||
        code === 'doc_owner_must_transfer'
      )
        throw new DocActionDenied({
          action: 'Doc.Users.Manage',
          spaceId: workspaceId,
          docId,
        });
      throw error;
    }
  }
}
