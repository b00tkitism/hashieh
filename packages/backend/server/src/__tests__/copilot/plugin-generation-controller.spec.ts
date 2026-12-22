import { ForbiddenException } from '@nestjs/common';
import test from 'ava';

import { BadRequest } from '../../base';
import type { BackendRuntimeProvider } from '../../core/backend-runtime';
import type { CopilotAccessService } from '../../plugins/copilot/access';
import { PluginGenerationController } from '../../plugins/copilot/plugin-generation-controller';
import type { CapabilityRuntime } from '../../plugins/copilot/runtime/capability-runtime';

function fixture() {
  const calls: unknown[] = [];
  const state = {
    accessError: undefined as Error | undefined,
    routeError: undefined as Error | undefined,
  };
  const controller = new PluginGenerationController(
    {
      sessionCollection: async (scope: unknown) => {
        calls.push({ access: scope });
        if (state.accessError) throw state.accessError;
        return 'canonical';
      },
    } as unknown as CopilotAccessService,
    {
      getCopilotRouteOptions: () => ({ routeId: 'chat', choices: [] }),
    } as unknown as BackendRuntimeProvider,
    {
      assertRoute: async (...arguments_: unknown[]) => {
        calls.push({ route: arguments_ });
        if (state.routeError) throw state.routeError;
      },
    } as unknown as CapabilityRuntime
  );
  return { controller, calls, state };
}

test('plugin availability checks the authorized workspace route even without cloud choices', async assertion => {
  const { controller, calls } = fixture();
  const byokLeaseId = 'c909243c-5f5f-45bf-af55-a29b63371c8f';
  assertion.deepEqual(
    await controller.availability({ id: 'user' } as never, {
      workspaceId: 'workspace',
      byokLeaseId,
      routeTargetId: 'chosen',
    }),
    { available: true }
  );
  assertion.deepEqual(calls, [
    {
      access: {
        userId: 'user',
        workspaceId: 'workspace',
        action: 'Workspace.Copilot',
      },
    },
    {
      route: [
        'chat.default',
        {},
        {
          user: 'user',
          workspace: 'workspace',
          builtInRouteId: 'chat',
          managedTargetId: 'chosen',
          byokLeaseId,
          featureKind: 'chat',
        },
      ],
    },
  ]);
});

test('plugin availability rejects invalid inputs before authorization or route lookup', async assertion => {
  for (const query of [
    {},
    { workspaceId: '' },
    { workspaceId: 'x'.repeat(257) },
    { workspaceId: 'workspace', byokLeaseId: 'invalid' },
    { workspaceId: 'workspace', routeTargetId: '' },
    { workspaceId: 'workspace', userId: 'other' },
  ]) {
    const { controller, calls } = fixture();
    await assertion.throwsAsync(
      controller.availability({ id: 'user' } as never, query),
      { instanceOf: BadRequest }
    );
    assertion.deepEqual(calls, []);
  }
});

test('plugin availability preserves workspace denial and native route failures', async assertion => {
  const { controller, calls, state } = fixture();
  state.accessError = new ForbiddenException();
  await assertion.throwsAsync(
    controller.availability({ id: 'user' } as never, {
      workspaceId: 'workspace',
    }),
    { is: state.accessError }
  );
  assertion.is(calls.length, 1);
  state.accessError = undefined;
  state.routeError = new Error('No authorized provider');
  await assertion.throwsAsync(
    controller.availability({ id: 'user' } as never, {
      workspaceId: 'workspace',
    }),
    { is: state.routeError }
  );
  assertion.is(calls.length, 3);
});
