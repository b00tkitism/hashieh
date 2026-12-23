import { createWorkspaceByokLocalLease } from '../../core/src/blocksuite/ai/runtime/request/byok-local-lease';
import { pluginAIError } from '../../core/src/blocksuite/ai/runtime/request/plugin-stream';
import {
  getAIRequestService,
  getAIRequestWorkspaceId,
  hasAIRequestService,
  watchAIRequestService,
} from '../../core/src/blocksuite/ai/runtime/request/provider';
import { AIModelService } from '../../core/src/modules/ai-button/services/models';
import { AuthService } from '../../core/src/modules/cloud/services/auth';
import { DefaultServerService } from '../../core/src/modules/cloud/services/default-server';
import { FetchService } from '../../core/src/modules/cloud/services/fetch';
import { GraphQLService } from '../../core/src/modules/cloud/services/graphql';
import { WorkspaceServerService } from '../../core/src/modules/cloud/services/workspace-server';
import type { Workspace } from '../../core/src/modules/workspace';
import { type AIAdapter, AIError, type AIScope } from './ai';

const promptName = 'Chat With AFFiNE AI';

function failure(error: unknown, signal: AbortSignal) {
  if (error instanceof AIError) {
    return error.code;
  }
  let { code } = pluginAIError(error);
  if (code === 'cancelled' && !signal.aborted) {
    // FetchService reports its own time limit as an aborted request.
    code = 'timeout';
  }
  const lost = code === 'timeout' || code === 'transport';
  return lost && typeof navigator !== 'undefined' && !navigator.onLine
    ? 'offline'
    : code;
}

export function affineAI(getWorkspace: () => Workspace): AIAdapter {
  const resolved = new WeakMap<
    AbortSignal,
    Awaited<ReturnType<typeof resolve>>
  >();

  function current(scope: AIScope) {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new AIError('offline');
    }
    const workspace = getWorkspace();
    if (
      workspace.id !== scope.workspaceId ||
      !hasAIRequestService() ||
      getAIRequestWorkspaceId() !== workspace.id ||
      !workspace.featureFlagService.flags.enable_ai.value
    ) {
      throw new AIError('unavailable');
    }
    const binding = workspace.scope.get(WorkspaceServerService);
    const server =
      binding.server ??
      (workspace.flavour === 'local'
        ? workspace.scope.get(DefaultServerService).server
        : null);
    if (!server) throw new AIError('unavailable');
    const auth = server.scope.get(AuthService);
    const request = getAIRequestService();
    if (
      auth.session.account$.value?.id !== scope.account ||
      request.client.gql !== server.scope.get(GraphQLService).gql
    ) {
      throw new AIError('permission_denied');
    }
    return { workspace, request, auth, server, binding };
  }

  async function resolve(scope: AIScope, signal: AbortSignal) {
    signal.throwIfAborted();
    const context = current(scope);
    const response = await context.server.scope
      .get(FetchService)
      .fetch('/api/copilot/plugins/capabilities', { signal, timeout: 5000 });
    const text = await response.text();
    if (text.length > 1024) {
      throw new AIError('unavailable');
    }
    const capabilities: unknown = JSON.parse(text);
    if (
      !capabilities ||
      typeof capabilities !== 'object' ||
      !('generation' in capabilities) ||
      capabilities.generation !== 1
    ) {
      throw new AIError('unavailable');
    }
    const routes = await context.request.getPluginRoutes(signal);
    const preferred = context.server.scope
      .get(AIModelService)
      .getModel(scope.workspaceId, promptName);
    const routeTargetId = routes?.choices.some(
      choice => choice.id === preferred && choice.available
    )
      ? preferred
      : undefined;
    if ('routeCheck' in capabilities && capabilities.routeCheck === 1) {
      const byokLeaseId = await createWorkspaceByokLocalLease(
        context.request.client,
        scope.workspaceId,
        signal
      );
      const parameters = new URLSearchParams({
        workspaceId: scope.workspaceId,
      });
      if (byokLeaseId) parameters.set('byokLeaseId', byokLeaseId);
      if (routeTargetId) parameters.set('routeTargetId', routeTargetId);
      const availability = await context.server.scope
        .get(FetchService)
        .fetch(`/api/copilot/plugins/availability?${parameters}`, {
          signal,
          timeout: 5000,
        });
      if (!availability.ok) {
        throw Object.assign(new Error('Plugin route is unavailable'), {
          status: availability.status,
        });
      }
      const body = await availability.text();
      if (body.length > 1024) throw new AIError('unavailable');
      const result: unknown = JSON.parse(body);
      if (
        !result ||
        typeof result !== 'object' ||
        !('available' in result) ||
        result.available !== true
      ) {
        throw new AIError('unavailable');
      }
    } else if (!routes?.choices.some(choice => choice.available)) {
      throw new AIError('unavailable');
    }
    signal.throwIfAborted();
    const refreshed = current(scope);
    if (
      refreshed.request !== context.request ||
      refreshed.server !== context.server
    ) {
      throw new AIError('stale_context');
    }
    return {
      ...context,
      routeTargetId,
      reportsFinish:
        'finishReason' in capabilities && capabilities.finishReason === 1,
      ephemeral: 'ephemeral' in capabilities && capabilities.ephemeral === 1,
    };
  }

  return {
    async availability(scope, signal) {
      try {
        const context = await resolve(scope, signal);
        resolved.set(signal, context);
        return context.reportsFinish
          ? { available: true }
          : { available: true, finishReason: 'unknown' };
      } catch (error) {
        const code = failure(error, signal);
        return {
          available: false,
          reason: code === 'provider' ? 'unavailable' : code,
        };
      }
    },
    async *stream(input, scope, signal) {
      const context = resolved.get(signal);
      resolved.delete(signal);
      if (!context) {
        throw new AIError('unavailable');
      }
      const controller = new AbortController();
      const combined = AbortSignal.any([signal, controller.signal]);
      const check = () => {
        try {
          const refreshed = current(scope);
          if (
            refreshed.request !== context.request ||
            refreshed.server !== context.server
          ) {
            throw new AIError('stale_context');
          }
        } catch (error) {
          controller.abort(
            error instanceof AIError ? error : new AIError('unavailable')
          );
        }
      };
      const account = context.auth.session.account$.subscribe(check);
      const feature =
        context.workspace.featureFlagService.flags.enable_ai.$.subscribe(check);
      const provider = watchAIRequestService(check);
      const binding = context.binding.server$.subscribe(check);
      globalThis.addEventListener('offline', check);
      try {
        check();
        combined.throwIfAborted();
        for await (const text of context.request.generatePluginText({
          workspaceId: scope.workspaceId,
          content: JSON.stringify({
            instruction: input.prompt,
            context: input.context,
          }),
          signal: combined,
          maxOutputChars: input.maxOutputChars,
          routeTargetId: context.routeTargetId,
          ephemeral: context.ephemeral,
        })) {
          check();
          combined.throwIfAborted();
          yield { type: 'text', text };
        }
        check();
        combined.throwIfAborted();
        yield { type: 'complete' };
      } catch (error) {
        if (controller.signal.aborted) {
          throw controller.signal.reason;
        }
        throw new AIError(failure(error, combined));
      } finally {
        account.unsubscribe();
        feature.unsubscribe();
        provider();
        binding.unsubscribe();
        globalThis.removeEventListener('offline', check);
      }
    },
  };
}
