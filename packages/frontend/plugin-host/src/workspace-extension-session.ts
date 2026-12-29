import type { RealtimeRequestOutputOf } from '@affine/realtime';
import {
  type ExtensionSnapshot,
  type PolicyCommit,
  type PolicyEdit,
  type PolicyTarget,
  type WorkspacePolicyReply,
  workspacePolicyReply,
} from '@affine/realtime/extension-policy';

import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import type { Options } from './plugin';

export type ExtensionPolicyClient = {
  target: PolicyTarget;
  origin: string;
  serverKey: string;
  same(): boolean;
  watchAccount(end: () => void): () => void;
  access(
    signal: AbortSignal
  ): Promise<RealtimeRequestOutputOf<'workspace.access.get'>>;
  subscribe(
    modern: boolean,
    events: {
      ready(): void;
      changed(policy: boolean): void;
      failed(): void;
      offline(): void;
    },
    personalAccessEvents: boolean
  ): () => void;
  get(signal: AbortSignal): Promise<WorkspacePolicyReply>;
  review(input: PolicyEdit, signal: AbortSignal): Promise<WorkspacePolicyReply>;
  apply(
    input: PolicyCommit,
    signal: AbortSignal
  ): Promise<WorkspacePolicyReply>;
};

export const policyError = () =>
  new PluginError('unavailable', 'Workspace policy unavailable');
export const oldPolicy = () =>
  new PluginError('stale', 'Review the workspace policy again');
export const deniedPolicy = () =>
  new PluginError('permission_denied', 'Restricted by workspace policy');

export function policyResult(client: ExtensionPolicyClient, reply: unknown) {
  const { workspaceId, accountId } = client.target;
  const parsed = workspacePolicyReply.safeParse(reply);
  if (
    !parsed.success ||
    parsed.data.accountId !== accountId ||
    parsed.data.workspaceId !== workspaceId ||
    !client.same()
  )
    throw policyError();
  const result = parsed.data.result;
  if (result.status === 'denied') throw deniedPolicy();
  if (result.status === 'stale') throw oldPolicy();
  return result;
}

type History = 'legacy' | 'open' | 'restricted' | 'paused';

/** No rule, name, or grant is cached. Keep an account and origin scoped
 * marker to distinguish an offline profile from an unverified server. */
export function policyHistory(storage: Options['storage']) {
  const session = new Map<string, History>();
  const keyOf = ({ serverKey, target }: ExtensionPolicyClient) =>
    'workspace-extension-policy:' +
    JSON.stringify([serverKey, target.accountId, target.workspaceId]);
  return {
    read(client: ExtensionPolicyClient): History | undefined {
      const key = keyOf(client);
      try {
        const profile = storage.getItem(key);
        if (profile === 'restricted' || session.get(key) === 'restricted')
          return 'restricted';
        if (profile === 'paused' || session.get(key) === 'paused')
          return 'paused';
        if (profile === 'open' || profile === 'legacy') return profile;
      } catch {
        // A private browsing profile can still use its live checks.
      }
      return session.get(key);
    },
    invalidate(client: ExtensionPolicyClient) {
      const before = this.read(client);
      this.save(
        client,
        before === 'restricted' || before === 'open' ? 'restricted' : 'paused'
      );
    },
    save(client: ExtensionPolicyClient, value: History) {
      const key = keyOf(client);
      session.set(key, value);
      try {
        storage.setItem(key, value);
      } catch {
        if (value === 'restricted' || value === 'paused') {
          try {
            storage.removeItem(key);
          } catch {
            /* No persistent storage. */
          }
        }
      }
    },
  };
}

export type PolicyHistory = ReturnType<typeof policyHistory>;

export function duringPolicy(signal: AbortSignal, stop: () => void) {
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
}

function negotiated(
  client: ExtensionPolicyClient,
  access: Awaited<ReturnType<ExtensionPolicyClient['access']>>
) {
  if (
    !client.same() ||
    access?.workspaceId !== client.target.workspaceId ||
    access.accountId !== client.target.accountId ||
    access.access?.permissions?.Workspace_Read !== true ||
    access.access.permissions.Workspace_Sync !== true
  )
    throw deniedPolicy();
  if (access.extensionPolicy !== undefined && access.extensionPolicy !== 1)
    throw policyError();
  return access.extensionPolicy === 1;
}

export type InvalidPolicy =
  | 'policy'
  | 'access'
  | 'offline'
  | 'failure'
  | 'account';

/** Wait for all subscription acknowledgements before taking a snapshot.
 * Legacy is an explicit authenticated access reply, never a request failure. */
export async function watchPolicy(
  client: ExtensionPolicyClient,
  history: PolicyHistory,
  signal: AbortSignal,
  invalidated: (why: InvalidPolicy) => void
): Promise<ExtensionSnapshot | null> {
  const end = (why: InvalidPolicy) => {
    if (signal.aborted) return;
    if (why === 'policy') history.save(client, 'restricted');
    if (why === 'access' || why === 'failure') history.invalidate(client);
    invalidated(why);
  };
  duringPolicy(
    signal,
    client.watchAccount(() => end('account'))
  );
  signal.throwIfAborted();
  const run = async () => {
    const access = await client.access(signal);
    const modern = negotiated(client, access);
    signal.throwIfAborted();
    const before = history.read(client);
    if (!modern && (before === 'open' || before === 'restricted'))
      throw policyError();
    if (modern && before !== 'open') history.save(client, 'restricted');
    await new Promise<void>((ready, reject) => {
      const failed = (why: InvalidPolicy) => {
        reject(policyError());
        end(why);
      };
      const close = client.subscribe(
        modern,
        {
          ready,
          changed: policy => failed(policy ? 'policy' : 'access'),
          failed: () => failed('failure'),
          offline: () => failed('offline'),
        },
        modern && access.personalAccessEvents === 1
      );
      duringPolicy(signal, close);
    });
    signal.throwIfAborted();
    if (!modern) {
      const upgraded = negotiated(client, await client.access(signal));
      signal.throwIfAborted();
      if (upgraded) {
        history.save(client, 'restricted');
        throw policyError();
      }
      history.save(client, 'legacy');
      return null;
    }
    const result = policyResult(client, await client.get(signal));
    signal.throwIfAborted();
    if (result.status !== 'current') throw policyError();
    const { policy, revision, canManage } = result;
    const restricted =
      policy.otherwise === 'restrict' ||
      policy.rules.some(rule => rule.decision === 'restrict' || rule.version);
    history.save(client, restricted ? 'restricted' : 'open');
    return { policy, revision, canManage };
  };
  return bounded(() => abortable(signal, run()), 16000);
}
