import type { FrameworkProvider } from '@toeverything/infra';

import type * as CloudModule from '../../core/src/modules/cloud';
import { affineWorkspace } from './affine-workspace';
import type { Host } from './host';
import { followRecordPages, forgetRecordPages } from './record-offline-storage';
import { readSession, sessionAccount } from './session';

// Loaded after the first render, so the caller passes the module in.
type Cloud = Pick<
  typeof CloudModule,
  | 'AccountChanged'
  | 'AuthService'
  | 'DefaultServerService'
  | 'WorkspaceServerService'
>;

type Options = {
  cloud: Cloud;
  framework: Pick<FrameworkProvider, 'get'>;
  /** Load the page again. Nothing of the old account may stay in memory. */
  reload(): void;
  /** A native client opened a workspace whose data belongs to this account. */
  onDataAccount?(account: CloudModule.AuthAccountInfo, flavour: string): void;
};

/** Owns plugin data in a server workspace while nobody is signed in. */
const signedOut = 'anonymous';

/**
 * Follow who is signed in. `ready` settles before the first activation: true
 * to start, false if this page must not run plugins.
 */
export function connectAccounts(
  runtime: Host,
  { cloud, framework, reload, onDataAccount }: Options
) {
  const { binding } = runtime;
  const native = runtime.account === undefined;
  const cleanups: (() => void)[] = [
    followRecordPages(runtime.storage, (id, release) => {
      const entry = runtime.entries.get(id);
      return (
        !!entry &&
        entry.source.installed &&
        entry.source.enabled &&
        !entry.source.revoked &&
        entry.source.approval === release &&
        entry.source.savedApproval === release &&
        runtime.grants.has(entry, 'records.read') &&
        runtime.grants.has(entry, 'records.offline')
      );
    }),
  ];
  let stopped = false;
  let leaveWorkspace: (() => void) | undefined;
  let resolveScope: ((ready: boolean) => void) | undefined;
  const dispose = () => {
    stopped = true;
    leaveWorkspace?.();
    leaveWorkspace = undefined;
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
    resolveScope?.(false);
  };
  const restart = () => {
    forgetRecordPages(runtime.storage);
    dispose();
    runtime.update();
    reload();
  };

  function setAIAccount(id?: string) {
    if (runtime.aiAccount !== id) {
      runtime.aiAccount = id;
      // Running requests and tool lists recheck the account on each update.
      runtime.update();
    }
  }

  function follow() {
    leaveWorkspace?.();
    leaveWorkspace = undefined;
    const current = binding.displayedWorkspace;
    if (!current) {
      setAIAccount();
      return;
    }
    const workspace = affineWorkspace(current);
    const local = workspace.flavour === 'local';
    const bound = workspace.scope.get(cloud.WorkspaceServerService);
    let account: { unsubscribe(): void } | undefined;
    let scope: string | undefined;
    let settled = false;
    const refresh = () => {
      if (!settled) {
        return;
      }
      const user = auth()?.session.account$.value ?? undefined;
      setAIAccount(user?.id);
      if (!native) {
        return;
      }
      const next = local ? 'local' : (user?.id ?? signedOut);
      if (scope === undefined) {
        scope = next;
        runtime.setDataAccount(next);
        if (user && !local) {
          onDataAccount?.(user, workspace.flavour);
        }
        resolveScope?.(true);
      } else if (scope !== next) {
        // Plugins may hold the previous account's data in memory.
        restart();
      }
    };
    const auth = () => {
      // The same server that ai-adapter.ts sends this workspace's requests to.
      const server =
        bound.server ??
        (local
          ? workspace.scope.get(cloud.DefaultServerService).server
          : undefined);
      return server?.scope.get(cloud.AuthService);
    };
    const server = bound.server$.subscribe(() => {
      account?.unsubscribe();
      account = auth()?.session.account$.subscribe(refresh);
      refresh();
    });
    leaveWorkspace = () => {
      server.unsubscribe();
      account?.unsubscribe();
    };
    // Subscribing reports each current value. Act on them once, together.
    settled = true;
    refresh();
  }

  async function confirmSession() {
    const { scope } = framework.get(cloud.DefaultServerService).server;
    const change = (id: string) => {
      if (id === runtime.account || stopped) {
        return false;
      }
      runtime.account = id;
      restart();
      return true;
    };
    cleanups.push(
      scope.eventBus.on(cloud.AccountChanged, account => {
        change(account?.id ?? 'local');
      })
    );
    // Imports shared one lookup, and a change may have come before this
    // subscription. The cached profile can still be empty on first login, so
    // it only counts when the server cannot be asked.
    const cached = scope.get(cloud.AuthService).session.account$.value;
    const matches = (cached?.id ?? 'local') === runtime.account;
    const session = await readSession({ retry: !matches });
    if (stopped) {
      return false;
    }
    if (session.kind === 'unreachable') {
      if (!matches) {
        runtime.errors.push(
          'Plugin activation deferred: session unavailable. Reload to retry.'
        );
        runtime.update();
      }
      return matches;
    }
    return !change(sessionAccount(session));
  }

  const ready = native
    ? // Settings and device data belong to the workspace's account, so plugins
      // wait for the first workspace instead of starting with someone else's.
      new Promise<boolean>(resolve => {
        resolveScope = resolve;
      })
    : confirmSession();
  // Suspending extension access must never detach the native account
  // listener. In particular a policy check can race the sign-out event.
  if (binding.policy) cleanups.push(binding.displayedChanged.subscribe(follow));
  else
    cleanups.push(
      binding.opened.subscribe(follow),
      binding.closed.subscribe(() => {
        if (!binding.workspace) {
          follow();
        }
      })
    );
  follow();
  return { ready, dispose };
}
