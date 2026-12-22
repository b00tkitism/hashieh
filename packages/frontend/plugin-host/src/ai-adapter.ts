import { pluginAIError } from '../../core/src/blocksuite/ai/runtime/request/plugin-stream';
import {
  getAIRequestService,
  getAIRequestWorkspaceId,
  hasAIRequestService,
  watchAIRequestService,
} from '../../core/src/blocksuite/ai/runtime/request/provider';
import { AIModelService } from '../../core/src/modules/ai-button/services/models';
import { AuthService } from '../../core/src/modules/cloud/services/auth';
import { FetchService } from '../../core/src/modules/cloud/services/fetch';
import { GraphQLService } from '../../core/src/modules/cloud/services/graphql';
import type { Workspace } from '../../core/src/modules/workspace';
import { type AIAdapter, AIError, type AIScope } from './ai';

const promptName = 'Chat With AFFiNE AI';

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
    const auth = workspace.scope.get(AuthService);
    const request = getAIRequestService();
    if (
      auth.session.account$.value?.id !== scope.account ||
      request.client.gql !== workspace.scope.get(GraphQLService).gql
    ) {
      throw new AIError('permission_denied');
    }
    return { workspace, request, auth };
  }

  async function resolve(scope: AIScope, signal: AbortSignal) {
    signal.throwIfAborted();
    const context = current(scope);
    const response = await context.workspace.scope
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
    if (!routes?.choices.some(choice => choice.available)) {
      throw new AIError('unavailable');
    }
    const preferred = context.workspace.scope
      .get(AIModelService)
      .getModel(scope.workspaceId, promptName);
    const routeTargetId = routes.choices.some(
      choice => choice.id === preferred && choice.available
    )
      ? preferred
      : undefined;
    signal.throwIfAborted();
    if (current(scope).request !== context.request) {
      throw new AIError('stale_context');
    }
    return { ...context, routeTargetId };
  }

  return {
    async availability(scope, signal) {
      try {
        resolved.set(signal, await resolve(scope, signal));
        return { available: true };
      } catch (error) {
        const code =
          error instanceof AIError ? error.code : pluginAIError(error).code;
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
          if (current(scope).request !== context.request) {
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
        throw new AIError(pluginAIError(error).code);
      } finally {
        account.unsubscribe();
        feature.unsubscribe();
        provider();
        globalThis.removeEventListener('offline', check);
      }
    },
  };
}
