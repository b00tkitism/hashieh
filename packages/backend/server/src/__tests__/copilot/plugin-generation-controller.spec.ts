import { EventEmitter } from 'node:events';

import { ForbiddenException } from '@nestjs/common';
import test from 'ava';

import { BadRequest } from '../../base';
import type { BackendRuntimeProvider } from '../../core/backend-runtime';
import type { CopilotAccessService } from '../../plugins/copilot/access';
import { PluginGenerationController } from '../../plugins/copilot/plugin-generation-controller';
import { DocumentRetrievalService } from '../../plugins/copilot/retrieval/document';
import type { CapabilityRuntime } from '../../plugins/copilot/runtime/capability-runtime';

function fixture() {
  const calls: unknown[] = [];
  const state = {
    accessError: undefined as Error | undefined,
    routeError: undefined as Error | undefined,
    mode: 'canonical',
    hits: undefined as object[] | undefined,
  };
  const controller = new PluginGenerationController(
    {
      sessionCollection: async (scope: unknown) => {
        calls.push({ access: scope });
        if (state.accessError) throw state.accessError;
        return state.mode;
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
    } as unknown as CapabilityRuntime,
    {
      searchMeaning: async (...arguments_: unknown[]) => {
        calls.push({ search: arguments_.slice(0, 3) });
        return state.hits;
      },
    } as unknown as DocumentRetrievalService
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

test('plugin search answers only for authorized workspaces with embeddings', async assertion => {
  const { controller, calls, state } = fixture();
  const search = (body: object) =>
    controller.search(
      { id: 'user' } as never,
      { socket: new EventEmitter() } as never,
      body
    );
  const body = { workspaceId: 'workspace', query: ' plan ', limit: 3 };
  assertion.deepEqual(await search(body), { available: false });
  assertion.deepEqual(calls[1], {
    search: [
      { user: 'user', workspace: 'workspace', byokLeaseId: undefined },
      'plan',
      3,
    ],
  });
  state.hits = [
    {
      docId: 'note',
      blockId: 'block',
      title: 'Note',
      excerpt: 'The plan',
      score: 0.5,
      unitId: 'internal',
      visibility: 'page',
    },
  ];
  assertion.deepEqual(await search(body), {
    available: true,
    hits: [
      {
        docId: 'note',
        blockId: 'block',
        title: 'Note',
        excerpt: 'The plan',
        score: 0.5,
      },
    ],
  });
  // The server has no notes of a local workspace.
  state.mode = 'personal';
  assertion.deepEqual(await search(body), { available: false });

  calls.length = 0;
  for (const invalid of [
    {},
    { ...body, query: ' ' },
    { ...body, limit: 21 },
    { ...body, userId: 'other' },
  ]) {
    await assertion.throwsAsync(search(invalid), { instanceOf: BadRequest });
  }
  assertion.deepEqual(calls, []);
  state.accessError = new ForbiddenException();
  await assertion.throwsAsync(search(body), { is: state.accessError });
  assertion.is(calls.length, 1);
});

test('search by meaning filters, renames and never falls back to words', async assertion => {
  const state = {
    canEmbedding: true,
    lexical: [] as object[] | null,
    vector: [
      { docId: 'stored-a', content: 'mine', visibility: 'page', unitId: '1' },
      { docId: 'secret', content: 'theirs', visibility: 'page', unitId: '2' },
    ],
    fails: false,
  };
  const service = new DocumentRetrievalService(
    {
      user: () => ({
        workspace: () => ({
          docs: async (items: { docId: string }[], action: string) => {
            assertion.is(action, 'Doc.Read');
            return items.filter(({ docId }) => docId !== 'secret');
          },
        }),
      }),
    } as never,
    { searchDocsByKeyword: async () => state.lexical ?? [] } as never,
    {
      get canEmbedding() {
        return state.canEmbedding;
      },
      matchWorkspaceDocCandidates: async () => {
        if (state.fails) throw new Error('no embeddings');
        return state.vector;
      },
      rerankWorkspaceDocs: async (
        _workspace: string,
        _query: string,
        candidates: unknown[]
      ) => candidates,
    } as never,
    { doc: { findMetas: async () => [] } } as never,
    {
      getDocIdAliases: async () => new Map([['a', 'stored-a']]),
    } as never
  );
  const search = () =>
    service.searchMeaning({ user: 'user', workspace: 'workspace' }, 'plan', 5);
  assertion.deepEqual(
    (await search())?.map(({ docId, excerpt }) => [docId, excerpt]),
    [['a', 'mine']]
  );
  state.fails = true;
  assertion.is(await search(), undefined);
  state.canEmbedding = false;
  assertion.is(await search(), undefined);
});
