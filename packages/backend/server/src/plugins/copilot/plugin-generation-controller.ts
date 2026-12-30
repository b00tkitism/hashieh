import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { BadRequest, NoCopilotProviderAvailable } from '../../base';
import { CurrentUser } from '../../core/auth';
import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { CopilotAccessService } from './access';
import { CopilotEnabled } from './feature';
import { DocumentRetrievalService } from './retrieval/document';
import { CapabilityRuntime } from './runtime/capability-runtime';
import { PLUGIN_ROUTE_PROMPT } from './runtime/plugin-chat';
import { getReaderSignal } from './utils';

const availabilityQuery = z
  .object({
    workspaceId: z.string().min(1).max(256),
    byokLeaseId: z.string().uuid().optional(),
    routeTargetId: z.string().min(1).max(256).optional(),
  })
  .strict();

const searchBody = z
  .object({
    workspaceId: z.string().min(1).max(256),
    query: z.string().trim().min(1).max(2000),
    limit: z.number().int().min(1).max(20),
    byokLeaseId: z.string().uuid().optional(),
  })
  .strict();

@CopilotEnabled()
@Controller('/api/copilot/plugins')
export class PluginGenerationController {
  constructor(
    private readonly access: CopilotAccessService,
    private readonly backend: BackendRuntimeProvider,
    private readonly runtime: CapabilityRuntime,
    private readonly retrieval: DocumentRetrievalService
  ) {}

  @Get('/availability')
  async availability(
    @CurrentUser() user: CurrentUser,
    @Query() query: unknown
  ) {
    const parsed = availabilityQuery.safeParse(query);
    if (!parsed.success) {
      throw new BadRequest('Invalid plugin availability request');
    }
    const { workspaceId, byokLeaseId, routeTargetId } = parsed.data;
    await this.access.sessionCollection({
      userId: user.id,
      workspaceId,
      action: 'Workspace.Copilot',
    });
    const route = this.backend.getCopilotRouteOptions(PLUGIN_ROUTE_PROMPT);
    if (!route) {
      throw new NoCopilotProviderAvailable({ modelId: 'auto' });
    }
    await this.runtime.assertRoute(
      'chat.default',
      {},
      {
        user: user.id,
        workspace: workspaceId,
        builtInRouteId: route.routeId,
        managedTargetId: routeTargetId,
        byokLeaseId,
        featureKind: 'chat',
      }
    );
    return { available: true };
  }

  /** Passages of notes that this user may read. The query is not logged. */
  @Post('/search')
  @HttpCode(200)
  async search(
    @CurrentUser() user: CurrentUser,
    @Req() req: Request,
    @Body() body: unknown
  ) {
    const parsed = searchBody.safeParse(body);
    if (!parsed.success) {
      throw new BadRequest('Invalid plugin search request');
    }
    const { workspaceId, query, limit, byokLeaseId } = parsed.data;
    const mode = await this.access.sessionCollection({
      userId: user.id,
      workspaceId,
      action: 'Workspace.Copilot',
    });
    // The server has no notes of a local workspace.
    const hits =
      mode === 'canonical'
        ? await this.retrieval.searchMeaning(
            { user: user.id, workspace: workspaceId, byokLeaseId },
            query,
            limit,
            getReaderSignal(req)
          )
        : undefined;
    return hits
      ? {
          available: true,
          hits: hits.map(({ docId, blockId, title, excerpt, score }) => ({
            docId,
            blockId,
            title,
            excerpt,
            score,
          })),
        }
      : { available: false };
  }
}
