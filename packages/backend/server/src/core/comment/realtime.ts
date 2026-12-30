import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import { BadRequest, DocActionDenied } from '../../base';
import { decodeWithJson, encodeWithJson } from '../../base/graphql';
import { backendRuntimeErrorCode } from '../backend-runtime';
import { DocReader } from '../doc/reader';
import { PermissionAccess } from '../permission';
import {
  realtimeCommentRoom,
  RealtimePublisher,
  RealtimeRegistry,
  registerRealtimeLiveQuery,
} from '../realtime';
import { paragraphSnapshot } from './paragraph-snapshot';
import type { CommentCursor } from './resolver';
import { CommentService } from './service';

export function commentRoom(workspaceId: string, docId: string) {
  return realtimeCommentRoom(workspaceId, docId);
}

export async function publishCommentChanged(
  reader: DocReader,
  publisher: RealtimePublisher,
  workspaceId: string,
  docId: string
) {
  const aliases = await reader.getDocIdAliases(workspaceId);
  const ids = new Set([docId]);
  for (const [logicalId, physicalId] of aliases) {
    if (physicalId === docId) ids.add(logicalId);
  }
  for (const docId of ids) {
    publisher.publish(
      'comment.changed',
      { workspaceId, docId },
      { changed: true }
    );
  }
}

@Injectable()
export class CommentRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly service: CommentService,
    private readonly ac: PermissionAccess,
    private readonly registry: RealtimeRegistry,
    private readonly docReader: DocReader,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  onModuleInit() {
    const id = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
    const target = { workspaceId: id, docId: id };
    this.registry.registerRequest({
      name: 'comment.entries.get',
      input: z
        .object({
          ...target,
          limit: z.number().int().min(1).max(50),
          id: id.optional(),
          threadId: id.optional(),
          after: id.optional(),
        })
        .strict()
        .refine(value => !value.id || (!value.threadId && !value.after)),
      handle: async ({ id: accountId }, query) => {
        const { workspaceId, docId } = query;
        const storage = await this.docReader.resolveStorageDocId(
          workspaceId,
          docId
        );
        await this.assertRead(accountId, workspaceId, storage);
        const page = await this.service.entries({ ...query, docId: storage });
        await this.assertRead(accountId, workspaceId, storage);
        return { accountId, workspaceId, docId, ...page };
      },
    });
    this.registry.registerRequest({
      name: 'comment.snapshot.replace',
      input: z
        .object({
          ...target,
          accountId: id,
          id,
          kind: z.enum(['comment', 'reply']),
          expectedUpdatedAt: z.number().int().positive().safe(),
          snapshot: paragraphSnapshot,
        })
        .strict(),
      handle: async (user, input) => {
        const { workspaceId, docId, accountId } = input;
        if (!this.publisher || accountId !== user.id)
          throw new BadRequest('Invalid comment editor');
        const storage = await this.docReader.resolveStorageDocId(
          workspaceId,
          docId
        );
        await this.assertRead(user.id, workspaceId, storage);
        try {
          const result = await this.service.replaceSnapshot({
            ...input,
            docId: storage,
          });
          if (result.status === 'updated')
            await publishCommentChanged(
              this.docReader,
              this.publisher,
              workspaceId,
              storage
            );
          return { accountId, workspaceId, docId, ...result };
        } catch (error) {
          if (backendRuntimeErrorCode(error) === 'domain_permission_denied')
            throw new DocActionDenied({
              spaceId: workspaceId,
              docId,
              action: 'Doc.Comments.Moderate',
            });
          throw error;
        }
      },
    });

    const input = z.object({
      workspaceId: z.string(),
      docId: z.string(),
      after: z.string().optional(),
      first: z.number().optional(),
    });

    registerRealtimeLiveQuery(this.registry, {
      request: {
        name: 'comment.changes.get',
        input,
        handle: async (user, payload) => {
          const docId = await this.docReader.resolveStorageDocId(
            payload.workspaceId,
            payload.docId
          );
          await this.assertRead(user.id, payload.workspaceId, docId);
          const cursor: CommentCursor = decodeWithJson(payload.after) ?? {};
          const limit = payload.first;
          const changes = await this.service.listCommentChanges(
            payload.workspaceId,
            docId,
            {
              commentUpdatedAt: cursor.commentUpdatedAt,
              replyUpdatedAt: cursor.replyUpdatedAt,
              take: limit ? limit + 1 : undefined,
            }
          );
          const pageChanges = limit ? changes.slice(0, limit) : changes;
          const endCursor = cursor;
          for (const change of pageChanges) {
            if (change.commentId) {
              endCursor.replyUpdatedAt = change.item.updatedAt;
            } else {
              endCursor.commentUpdatedAt = change.item.updatedAt;
            }
          }
          return {
            changes: pageChanges.map(change => ({
              id: change.id,
              action: change.action,
              item: change.item,
              commentId: change.commentId ?? null,
            })),
            startCursor: '',
            endCursor: encodeWithJson(endCursor),
            hasNextPage: limit ? changes.length > limit : false,
          };
        },
      },
      topic: {
        name: 'comment.changed',
        input: z.object({
          workspaceId: z.string(),
          docId: z.string(),
        }),
        authorize: async (user, payload) => {
          const docId = await this.docReader.resolveStorageDocId(
            payload.workspaceId,
            payload.docId
          );
          await this.assertRead(user.id, payload.workspaceId, docId);
        },
        room: (_user, payload) =>
          commentRoom(payload.workspaceId, payload.docId),
      },
    });
  }

  private async assertRead(userId: string, workspaceId: string, docId: string) {
    await this.ac
      .user(userId)
      .workspace(workspaceId)
      .doc(docId)
      .assert('Doc.Comments.Read');
  }
}
