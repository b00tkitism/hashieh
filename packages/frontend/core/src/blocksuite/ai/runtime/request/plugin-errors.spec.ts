/**
 * @vitest-environment happy-dom
 */
import { gqlFetcherFactory } from '@affine/graphql';
import { Framework } from '@toeverything/infra';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { FetchService } from '../../../../modules/cloud/services/fetch';
import { ServerService } from '../../../../modules/cloud/services/server';
import { CopilotClient } from './copilot-client';
import { pluginAIError } from './plugin-stream';

afterEach(() => vi.unstubAllGlobals());

function connect(respond: () => Promise<Response>) {
  vi.stubGlobal('fetch', respond);
  const framework = new Framework();
  framework.service(ServerService, {
    server: { serverMetadata: { baseUrl: 'https://server.example.test' } },
  } as any);
  framework.service(FetchService, [ServerService]);
  const { fetch } = framework.provider().get(FetchService);
  const client = new CopilotClient(
    gqlFetcherFactory('/graphql', fetch) as any,
    () => {
      throw new Error('Unexpected stream');
    }
  );
  return { fetch, client };
}

const refused = (status: number, name: string) => async () =>
  Response.json(
    { status, code: name, type: name, name, message: 'secret' },
    { status }
  );

describe('plugin errors of real requests', () => {
  test.each([
    [
      'a refused connection',
      async () => {
        throw new TypeError('Failed to fetch');
      },
      'transport',
    ],
    [
      'a gateway that gave up',
      async () => new Response('Gateway Timeout', { status: 504 }),
      'timeout',
    ],
    ['a refusal', refused(403, 'ACCESS_DENIED'), 'permission_denied'],
    ['a used-up quota', refused(402, 'COPILOT_QUOTA_EXCEEDED'), 'quota'],
    ['too many requests', refused(429, 'TOO_MANY_REQUEST'), 'rate_limited'],
    [
      'a proxy that slows clients down',
      async () => new Response('Slow down', { status: 429 }),
      'rate_limited',
    ],
    ['a server error', refused(500, 'INTERNAL_SERVER_ERROR'), 'provider'],
  ])('%s', async (_, respond, code) => {
    const { fetch, client } = connect(respond);
    // Availability calls the server directly, generation through the client.
    const direct = await fetch('/api/copilot/plugins').catch(error => error);
    expect(pluginAIError(direct).code).toBe(code);
    const session = await client
      .createSession({ workspaceId: 'workspace', promptName: 'prompt' } as any)
      .catch(error => error);
    expect(pluginAIError(session).code).toBe(code);
  });

  test.each([
    ['7', 7000],
    [new Date(Date.now() + 60_000).toUTCString(), 60_000],
    ['soon', undefined],
    [undefined, undefined],
  ])('a waiting time of %s', async (retryAfter, expected) => {
    const { fetch } = connect(
      async () =>
        new Response('{}', {
          status: 429,
          headers: retryAfter ? { 'Retry-After': retryAfter } : {},
        })
    );
    const { code, retryAfterMs } = pluginAIError(
      await fetch('/api/copilot/plugins').catch(error => error)
    );
    expect(code).toBe('rate_limited');
    if (expected === undefined) {
      expect(retryAfterMs).toBeUndefined();
    } else {
      expect(Math.abs((retryAfterMs ?? 0) - expected)).toBeLessThan(5000);
    }
  });
});
