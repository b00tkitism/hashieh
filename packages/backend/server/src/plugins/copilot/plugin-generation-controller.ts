import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import { BadRequest, NoCopilotProviderAvailable } from '../../base';
import { CurrentUser } from '../../core/auth';
import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { CopilotAccessService } from './access';
import { CopilotEnabled } from './feature';
import { CapabilityRuntime } from './runtime/capability-runtime';

const availabilityQuery = z
  .object({
    workspaceId: z.string().min(1).max(256),
    byokLeaseId: z.string().uuid().optional(),
    routeTargetId: z.string().min(1).max(256).optional(),
  })
  .strict();

@CopilotEnabled()
@Controller('/api/copilot/plugins')
export class PluginGenerationController {
  constructor(
    private readonly access: CopilotAccessService,
    private readonly backend: BackendRuntimeProvider,
    private readonly runtime: CapabilityRuntime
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
    const route = this.backend.getCopilotRouteOptions('Chat With AFFiNE AI');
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
}
