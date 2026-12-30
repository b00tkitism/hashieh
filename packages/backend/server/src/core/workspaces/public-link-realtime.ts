import type { PublicLinkAction, PublicLinkReview } from '@affine/realtime';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import {
  BadRequest,
  DocActionDenied,
  DocNotFound,
  EventBus,
  SpaceAccessDenied,
} from '../../base';
import { Models, PublicDocMode } from '../../models';
import { isOrdinaryWorkspaceDoc } from '../../native';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime/registry';
import { id, reviewedNote, sharedTitle, target } from './reviewed-note';

const actionSchema = z.enum([
  'publish_page',
  'publish_edgeless',
  'change_page',
  'change_edgeless',
  'copy',
  'revoke',
]);
const mode = z.union([
  z.literal(PublicDocMode.Page),
  z.literal(PublicDocMode.Edgeless),
]);
const nativeReview = reviewedNote
  .extend({ action: actionSchema, currentMode: mode.nullable() })
  .strict();
const reviewSchema = nativeReview.extend({ connectionId: id }).strict();

@Injectable()
export class DocPublicLinkRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly models: Models,
    private readonly runtime: BackendRuntimeProvider,
    private readonly events: EventBus,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'doc.public-link.get',
      input: target,
      handle: async ({ id: accountId }, { workspaceId, docId }) => {
        await this.access(accountId, workspaceId, docId, 'copy');
        const row = await this.models.doc.getDocInfo(workspaceId, docId);
        if (!row || row.blocked)
          throw new DocNotFound({ spaceId: workspaceId, docId });
        return {
          accountId,
          workspaceId,
          docId,
          mode: row.public ? mode.parse(row.mode) : null,
        };
      },
    });
    this.registry?.registerRequest({
      name: 'doc.public-links.list',
      input: z
        .object({
          workspaceId: id,
          after: id.optional(),
          limit: z.number().int().min(1).max(50),
        })
        .strict(),
      handle: async ({ id: accountId }, { workspaceId, after, limit }) => {
        const access = this.ac.user(accountId).workspace(workspaceId);
        await access.assert('Workspace.Sync');
        const rows = await this.models.doc.publishedPage(
          workspaceId,
          after,
          limit + 1
        );
        // Never send an inaccessible ID as a pagination cursor, even for
        // a page that changed between selection and permission evaluation.
        if (
          rows.some(row => !isOrdinaryWorkspaceDoc(workspaceId, row.docId)) ||
          (rows.length &&
            (await access.docs(rows, 'Doc.Read')).length !== rows.length)
        ) {
          throw new SpaceAccessDenied({ spaceId: workspaceId });
        }
        const items = rows
          .slice(0, limit)
          .map(row => ({ docId: row.docId, mode: mode.parse(row.mode) }));
        return {
          accountId,
          workspaceId,
          items,
          ...(rows.length > limit
            ? { nextAfter: items[items.length - 1].docId }
            : {}),
        };
      },
    });
    this.registry?.registerRequest({
      name: 'doc.public-link.review',
      input: target.extend({ action: actionSchema }).strict(),
      handle: async ({ id }, { workspaceId, docId, action }, context) => {
        if (!context?.connectionId)
          throw new BadRequest('Missing realtime connection');
        const result = await this.execute(id, workspaceId, docId, action);
        if (result === null) return { review: null, sharedTitle: null };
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
      name: 'doc.public-link.apply',
      input: z.object({ review: reviewSchema }).strict(),
      handle: async ({ id: accountId }, { review }, context) => {
        const { workspaceId, docId, action } = review;
        if (review.accountId !== accountId || action === 'copy')
          throw new BadRequest('Invalid public link request');
        const { connectionId, ...expected } = review;
        if (connectionId !== context?.connectionId) return { stale: true };
        const result = await this.execute(
          accountId,
          workspaceId,
          docId,
          action,
          expected
        );
        if (result === null) return { stale: true };
        this.events.emit('doc.public_state.changed', { workspaceId, docId });
        return {
          stale: false,
          accountId,
          workspaceId,
          docId,
          mode: result.public === true ? mode.parse(result.mode) : null,
        };
      },
    });
  }

  private async access(
    accountId: string,
    workspaceId: string,
    docId: string,
    action: PublicLinkAction
  ) {
    const access = this.ac.user(accountId);
    await access.workspace(workspaceId).assert('Workspace.Sync');
    if (!isOrdinaryWorkspaceDoc(workspaceId, docId))
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    const doc = access.doc(workspaceId, docId);
    await doc.assert('Doc.Read');
    const permission =
      action === 'copy'
        ? 'Doc.Read'
        : action === 'revoke'
          ? 'Doc.Unpublish'
          : 'Doc.Publish';
    if (permission !== 'Doc.Read') await doc.assert(permission);
    return permission;
  }

  private async execute(
    actorUserId: string,
    workspaceId: string,
    docId: string,
    action: PublicLinkAction,
    expected?: Omit<PublicLinkReview, 'connectionId'>
  ) {
    const permission = await this.access(
      actorUserId,
      workspaceId,
      docId,
      action
    );
    try {
      return await this.runtime.executeDomainCommandV1({
        command: 'reviewed_publication',
        actorUserId,
        workspaceId,
        docId,
        action,
        expected,
      });
    } catch (error) {
      const code = backendRuntimeErrorCode(error);
      if (code === 'doc_revision_conflict') return null;
      if (
        code === 'domain_permission_denied' ||
        code === 'workspace_not_found' ||
        code === 'workspace_readonly'
      ) {
        throw new DocActionDenied({
          action: permission,
          docId,
          spaceId: workspaceId,
        });
      }
      throw error;
    }
  }
}
