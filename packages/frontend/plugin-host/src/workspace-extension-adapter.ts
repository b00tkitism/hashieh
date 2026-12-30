import type { PolicyTarget } from '@affine/realtime/extension-policy';

import { WorkspaceServerService } from '../../core/src/modules/cloud';
import { affineWorkspace } from './affine-workspace';
import { PluginError } from './errors';
import type { Workspace } from './workspace';
import type { ExtensionPolicyClient } from './workspace-extension-session';

/** Only the shell resolves a workspace's private service and connection. */
export function workspacePolicyAdapter(
  workspace: Workspace
): ExtensionPolicyClient {
  const { scope } = affineWorkspace(workspace);
  const binding = scope.get(WorkspaceServerService);
  const server = binding.server;
  const accountId = server?.account$.value?.id;
  if (!server || !accountId || !URL.canParse(server.baseUrl))
    throw new PluginError('unavailable', 'Workspace account unavailable');
  const url = new URL(server.baseUrl);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw new PluginError('unavailable', 'Workspace server unavailable');
  const { realtime } = server;
  const workspaceId = workspace.id;
  const target: PolicyTarget = { workspaceId, accountId };
  const same = () =>
    binding.server === server &&
    server.account$.value?.id === accountId &&
    server.realtime === realtime &&
    workspace.id === workspaceId;
  const options = (signal: AbortSignal) => ({ signal, timeoutMs: 10000 });
  return {
    target,
    origin: url.origin,
    serverKey: url.origin + url.pathname,
    same,
    watchAccount(end) {
      const check = () => {
        if (!same()) end();
      };
      const subscription = server.account$.subscribe(check);
      try {
        subscription.add(binding.server$.subscribe(check));
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
      return () => subscription.unsubscribe();
    },
    access: signal =>
      realtime.request(
        'workspace.access.get',
        { workspaceId },
        options(signal)
      ),
    subscribe(
      modern,
      { ready, changed, failed, offline },
      personalAccessEvents
    ) {
      const waiting = new Set(modern ? ['access', 'policy'] : ['access']);
      if (personalAccessEvents) waiting.add('self');
      const observer = (key: string) => ({
        next(event: unknown) {
          if (event && typeof event === 'object') {
            if ('type' in event && event.type === 'ready') {
              if (waiting.delete(key) && !waiting.size) ready();
              return;
            }
            // The personal stream covers this account. Ordinary member
            // changes still refresh the app's roster without closing an
            // unrelated active workspace (including the inviting owner).
            if (
              key === 'access' &&
              personalAccessEvents &&
              'personalAccessEvents' in event &&
              event.personalAccessEvents === true
            )
              return;
            if (
              key === 'access' &&
              'reason' in event &&
              event.reason === 'quota-state-changed'
            )
              return;
          }
          changed(key === 'policy');
        },
        error: failed,
        complete: offline,
      });
      const config = { endOnDisconnect: true };
      const watch = realtime
        .subscribe('workspace.access.changed', { workspaceId }, config)
        .subscribe(observer('access'));
      try {
        if (personalAccessEvents)
          watch.add(
            realtime
              .subscribe(
                'workspace.access.changed',
                { workspaceId, self: true },
                config
              )
              .subscribe(observer('self'))
          );
        if (modern)
          watch.add(
            realtime
              .subscribe(
                'workspace.extensions.changed',
                { workspaceId },
                config
              )
              .subscribe(observer('policy'))
          );
      } catch (error) {
        watch.unsubscribe();
        throw error;
      }
      return () => watch.unsubscribe();
    },
    get: signal =>
      realtime.request('workspace.extensions.get', target, options(signal)),
    review: (input, signal) =>
      realtime.request(
        'workspace.extensions.review',
        { ...input, ...target },
        options(signal)
      ),
    apply: (input, signal) =>
      realtime.request(
        'workspace.extensions.apply',
        { ...input, ...target },
        options(signal)
      ),
  };
}
