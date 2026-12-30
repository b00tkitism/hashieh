import type { MentionFailure, MentionRequest } from '@affine/realtime';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';

import {
  BadRequest,
  DocActionDenied,
  EventBus,
  SpaceAccessDenied,
} from '../../base';
import {
  type DomainCommandInputV1,
  isOrdinaryWorkspaceDoc,
} from '../../native';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { paragraphSnapshot } from '../comment/paragraph-snapshot';
import { publishCommentChanged } from '../comment/realtime';
import { DocReader } from '../doc/reader';
import { PermissionAccess } from '../permission';
import { RealtimePublisher, RealtimeRegistry } from '../realtime';
import {
  id,
  reviewedNote,
  sharedTitle,
  target,
} from '../workspaces/reviewed-note';
import { NotificationService } from './service';

type Operation = Extract<
  DomainCommandInputV1,
  { command: 'native_mention' }
>['operation'];
const member = z.object({ id, name: z.string().max(65536) }).strict();
const mode = z.enum(['page', 'edgeless']);
const time = z.number().int().positive().safe();
const request = z
  .object({
    requestId: z.string().uuid(),
    memberId: id.max(100),
    docTitle: z.string().max(65536),
    draft: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('note'),
          blockId: id.max(100),
          text: z.string().max(65536),
          offset: z.number().int().min(0).max(65536),
          replace: z
            .object({ member: id.max(100), notification: id.optional() })
            .strict()
            .optional(),
          mode,
        })
        .strict(),
      z
        .object({
          kind: z.literal('comment'),
          threadId: id.nullable(),
          snapshot: paragraphSnapshot,
        })
        .strict(),
    ]),
  })
  .strict()
  .refine(({ draft, memberId }) => {
    if (draft.kind === 'note')
      return (
        draft.offset <= draft.text.length &&
        (!draft.replace ||
          (draft.replace.member !== memberId &&
            draft.text[draft.offset] === ' ')) &&
        !/[\uDC00-\uDFFF]/.test(draft.text[draft.offset] ?? '')
      );
    let count = 0;
    for (const block of draft.snapshot.blocks.children[0].children)
      for (const op of block.props.text.delta) {
        if (!op.attributes) continue;
        if (
          !('mention' in op.attributes) ||
          op.attributes.mention.member !== memberId
        )
          return false;
        count++;
      }
    return count === 1;
  });
const input = target.extend({ request }).strict();
const thread = z.object({ id, author: member, updatedAt: time, mode }).strict();
const reviewed = reviewedNote
  .extend({
    request,
    replaced: member.optional(),
    recipient: member,
    others: z.array(member).max(50),
    thread: thread.nullable(),
    published: z.boolean(),
  })
  .strict();
const approved = reviewed.extend({ connectionId: id }).strict();
const noteResult = z
  .object({
    update: z.object({ timestamp: time, data: z.string().min(1) }),
    notificationId: id,
  })
  .strict();
const postResult = z
  .object({ id, threadId: id, notificationIds: z.array(id).min(1).max(51) })
  .strict();

@Injectable()
export class MentionRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly permissions: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly events: EventBus,
    private readonly registry: RealtimeRegistry,
    private readonly publisher: RealtimePublisher,
    private readonly reader: DocReader,
    private readonly notifications: NotificationService
  ) {}
  onModuleInit() {
    this.registry.registerRequest({
      name: 'mention.review',
      input,
      handle: async (
        { id: actor },
        { workspaceId, docId, request },
        context
      ) => {
        const connectionId = context?.connectionId;
        if (!connectionId) throw new BadRequest('Missing realtime connection');
        const result = await this.execute(actor, workspaceId, docId, {
          action: 'review',
          request,
        });
        if ('error' in result) return result;
        return {
          review: { ...reviewed.parse(result.data.review), connectionId },
          sharedTitle: sharedTitle.parse(result.data.sharedTitle),
        };
      },
    });
    this.registry.registerRequest({
      name: 'mention.apply',
      input: z.object({ review: approved }).strict(),
      handle: async ({ id: accountId }, { review }, context) => {
        const { connectionId, ...expected } = review;
        if (accountId !== expected.accountId)
          throw new BadRequest('Invalid mention actor');
        if (!connectionId || connectionId !== context?.connectionId)
          return { error: 'stale' } as const;
        const { workspaceId, docId } = expected;
        const result = await this.execute(accountId, workspaceId, docId, {
          action: 'apply',
          expected,
        });
        if ('error' in result) return result;
        const scope = { workspaceId, docId, accountId };
        if (expected.request.draft.kind === 'note') {
          const { update, notificationId } = noteResult.parse(result.data);
          this.events.emit('doc.updates.pushed', {
            spaceType: 'workspace',
            spaceId: workspaceId,
            docId,
            updates: [Buffer.from(update.data, 'base64')],
            timestamp: update.timestamp,
            editor: accountId,
          });
          await Promise.allSettled([
            this.notifications.deliverMention(notificationId),
          ]);
          return {
            ...scope,
            status: expected.request.draft.replace
              ? ('updated' as const)
              : ('inserted' as const),
            updatedAt: update.timestamp,
          };
        }
        const { id, threadId, notificationIds } = postResult.parse(result.data);
        await Promise.allSettled([
          publishCommentChanged(
            this.reader,
            this.publisher,
            workspaceId,
            docId
          ),
          ...notificationIds.map(id => this.notifications.deliverComment(id)),
        ]);
        return { ...scope, status: 'posted' as const, id, threadId };
      },
    });
  }

  private async execute(
    actorUserId: string,
    workspaceId: string,
    docId: string,
    operation: Operation
  ): Promise<MentionFailure | { data: Record<string, unknown> }> {
    const request: MentionRequest =
      operation.action === 'review'
        ? operation.request
        : operation.expected.request;
    const comment = request.draft.kind === 'comment';
    const action = comment ? 'Doc.Comments.Create' : 'Doc.Update';
    if (
      actorUserId === request.memberId ||
      !isOrdinaryWorkspaceDoc(workspaceId, docId)
    )
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    const access = this.permissions.user(actorUserId);
    await access.workspace(workspaceId).assert('Workspace.Sync');
    await access.workspace(workspaceId).assert('Workspace.Users.Read');
    const doc = access.doc(workspaceId, docId);
    await doc.assert('Doc.Read');
    await doc.assert(action);
    if (comment) await doc.assert('Doc.Comments.Read');
    if ((await this.reader.resolveStorageDocId(workspaceId, docId)) !== docId)
      return { error: 'stale' };
    try {
      const data = await this.runtime.executeDomainCommandV1({
        command: 'native_mention',
        actorUserId,
        workspaceId,
        docId,
        operation,
      });
      return { data };
    } catch (error) {
      switch (backendRuntimeErrorCode(error)) {
        case 'source_too_large':
          return { error: 'limit' };
        case 'mention_unavailable':
          return { error: 'unavailable' };
        case 'doc_not_found':
          return { error: 'not_found' };
        case 'doc_revision_conflict':
          return { error: 'stale' };
        case 'domain_permission_denied':
        case 'workspace_not_found':
        case 'workspace_readonly':
          throw new DocActionDenied({ action, docId, spaceId: workspaceId });
        default:
          throw error;
      }
    }
  }
}
