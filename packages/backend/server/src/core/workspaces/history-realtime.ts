import type { HistoryFailure } from '@affine/realtime';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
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
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime/registry';
import { id, reviewedNote, sharedTitle, target } from './reviewed-note';

type Operation = Extract<
  DomainCommandInputV1,
  { command: 'page_history' }
>['operation'];
const time = z.number().int().positive().max(8640000000000000);
const selected = z
  .object({
    timestamp: time,
    expiresAt: time,
    author: z
      .object({ id, name: z.string().max(65536) })
      .strict()
      .nullable(),
    version: z.string().regex(/^\d{1,10}$/),
  })
  .strict();
const scope = target.extend({ accountId: id }).strict();
const listing = scope
  .extend({ items: z.array(selected).max(50), more: z.boolean() })
  .strict();
const snapshot = z
  .string()
  .min(1)
  .max(4 * Math.ceil((8 * 1024 * 1024) / 3));
const content = scope
  .extend({
    selected,
    title: sharedTitle,
    snapshot: snapshot.nullable(),
    current: snapshot.nullable(),
    updatedAt: time,
    permissionGeneration: z.string().regex(/^(0|[1-9]\d{0,18})$/),
  })
  .strict();
const nativeReview = reviewedNote
  .extend({ selected, title: z.string().max(65536), published: z.boolean() })
  .strict();
const reviewSchema = nativeReview.extend({ connectionId: id }).strict();
const update = z.object({ timestamp: time, data: snapshot }).strict();
const restored = z
  .object({ archivedAt: time, update, root: update.nullable() })
  .strict();

@Injectable()
export class PageHistoryRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly events: EventBus,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'doc.history.list',
      input: target
        .extend({
          before: time.optional(),
          limit: z.number().int().min(1).max(50),
        })
        .strict(),
      handle: async ({ id }, { workspaceId, docId, before, limit }) =>
        this.execute(
          id,
          workspaceId,
          docId,
          { action: 'list', before, limit },
          data => listing.parse(data)
        ),
    });
    this.registry?.registerRequest({
      name: 'doc.history.inspect',
      input: target
        .extend({
          timestamp: time,
          mode: z.enum(['preview', 'compare', 'check']),
        })
        .strict(),
      handle: async ({ id }, { workspaceId, docId, timestamp, mode }) =>
        this.execute(
          id,
          workspaceId,
          docId,
          { action: 'inspect', timestamp, mode },
          data => content.parse(data)
        ),
    });
    this.registry?.registerRequest({
      name: 'doc.history.review',
      input: target.extend({ timestamp: time }).strict(),
      handle: async ({ id }, { workspaceId, docId, timestamp }, context) => {
        const connectionId = context?.connectionId;
        if (!connectionId) throw new BadRequest('Missing realtime connection');
        return this.execute(
          id,
          workspaceId,
          docId,
          { action: 'restore', timestamp },
          data => ({
            review: { ...nativeReview.parse(data.review), connectionId },
            sharedTitle: sharedTitle.parse(data.sharedTitle),
          })
        );
      },
    });
    this.registry?.registerRequest({
      name: 'doc.history.apply',
      input: z.object({ review: reviewSchema }).strict(),
      handle: async ({ id: accountId }, { review }, context) => {
        const { connectionId, ...expected } = review;
        const {
          workspaceId,
          docId,
          selected: { timestamp },
        } = expected;
        if (expected.accountId !== accountId)
          throw new BadRequest('Invalid restore request');
        if (connectionId !== context?.connectionId)
          return { error: 'stale' } as const;
        return this.execute(
          accountId,
          workspaceId,
          docId,
          { action: 'restore', timestamp, expected },
          data => {
            const result = restored.parse(data);
            const publish = (id: string, delta: z.infer<typeof update>) => {
              this.events.emit('doc.updates.pushed', {
                spaceType: 'workspace',
                spaceId: workspaceId,
                docId: id,
                updates: [Buffer.from(delta.data, 'base64')],
                timestamp: delta.timestamp,
                editor: accountId,
              });
            };
            // Publish only after the history backup, note and optional shared
            // title have committed. All connected copies get the same delta.
            publish(docId, result.update);
            if (result.root) publish(workspaceId, result.root);
            return {
              accountId,
              workspaceId,
              docId,
              timestamp,
              archivedAt: result.archivedAt,
              updatedAt: result.update.timestamp,
            };
          }
        );
      },
    });
  }

  private async execute<T>(
    actorUserId: string,
    workspaceId: string,
    docId: string,
    operation: Operation,
    format: (value: Record<string, unknown>) => T
  ): Promise<T | HistoryFailure> {
    const access = this.ac.user(actorUserId);
    if (!isOrdinaryWorkspaceDoc(workspaceId, docId))
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    await access.workspace(workspaceId).assert('Workspace.Sync');
    await access.workspace(workspaceId).assert('Workspace.Users.Read');
    const doc = access.doc(workspaceId, docId);
    await doc.assert('Doc.Read');
    await doc.assert('Doc.History.Read');
    if (operation.action === 'restore') await doc.assert('Doc.Update');
    try {
      const data = await this.runtime.executeDomainCommandV1({
        command: 'page_history',
        actorUserId,
        workspaceId,
        docId,
        operation,
      });
      return format(data);
    } catch (error) {
      switch (backendRuntimeErrorCode(error)) {
        case 'source_too_large':
          return { error: 'limit' };
        case 'history_revision_unavailable':
          return { error: 'unavailable' };
        case 'doc_history_not_found':
        case 'doc_not_found':
          return { error: 'not_found' };
        case 'doc_revision_conflict':
          return { error: 'stale' };
        case 'domain_permission_denied':
        case 'workspace_not_found':
        case 'workspace_readonly':
          throw new DocActionDenied({
            action:
              operation.action === 'restore'
                ? 'Doc.Update'
                : 'Doc.History.Read',
            docId,
            spaceId: workspaceId,
          });
        default:
          throw error;
      }
    }
  }
}
