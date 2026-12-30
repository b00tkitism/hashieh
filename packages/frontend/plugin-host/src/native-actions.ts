import { z } from 'zod';

import type {
  NativeActionClient,
  NativeActionRegistration,
  NativeActionSupport,
} from '../types/preload';
import { type AccessContext, denied } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import {
  conflict,
  disabled,
  limit,
  type NativeActionScope,
  nativeActionScope,
  nativeSend,
  stale,
  support,
  unavailable,
} from './native-action-access';
import { actionAddress, actionTitle } from './native-action-contract';
import { receiveSharedFile } from './native-action-file';
import type { NativeActionProposal } from './native-action-review';
import { awaitNativeVisibility } from './native-action-visibility';
import { scopeOf } from './shortcuts';
import type { WorkspaceInfo } from './workspace';

const hidden = () => globalThis.document?.visibilityState === 'hidden';
const actions = 'native.actions';
const files = 'files.shared';
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const request = options.extend({
  kind: z.enum(['tray', 'shortcut', 'deepLink']),
  commandId: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[\w.-]+$/),
});
type Options = z.infer<typeof options>;
type Handle = { url?: string; signal: AbortSignal; dispose: () => void };

function commandProposal(
  row: Exclude<NativeActionRegistration, { kind: 'badge' }>,
  url?: string,
  run = false
): NativeActionProposal {
  return {
    kind: 'native-action',
    action: run ? 'run' : row.kind,
    command: { id: row.command, name: row.title },
    ...(url ? { url } : {}),
  };
}

export function nativeActionsAPI(
  context: AccessContext,
  native: NativeActionClient | undefined,
  confirm?: ConfirmChange
) {
  const { host, entry, check } = context;
  const active = new Set<string>();

  async function availability(): Promise<NativeActionSupport> {
    entry.lifetime.assertActive();
    if (!native || host.isShared) return disabled();
    const available = await support(native, entry.lifetime.signal);
    entry.lifetime.assertActive();
    if (host.isShared) return disabled();
    const controls = host.grants.has(entry, actions);
    return {
      tray: controls && available.tray,
      badge: controls && available.badge,
      deepLink: controls && available.deepLink,
      shortcut: controls && available.shortcut,
      sharedFile: host.grants.has(entry, files) && available.sharedFile,
    };
  }

  async function trigger(
    scope: NativeActionScope,
    row: NativeActionRegistration,
    url?: string
  ) {
    if (row.kind === 'badge') return;
    if (!(await awaitNativeVisibility(scope.signal))) return;
    await scope.authorize();
    if (hidden()) return;
    // Incoming links and launcher intents are externally generated. No
    // request is authority to execute a command, even from this app.
    if (row.kind !== 'tray') {
      const approved = await confirmedChange<boolean>(
        context,
        scope.session,
        confirm,
        async () => ({
          proposal: commandProposal(row, url, true),
          authorize: scope.authorize,
          commit: async () => true,
        })
      );
      if (approved !== true) return;
    }
    scope.check();
    if (hidden()) return;
    await host.runHandler(entry, row.command, []);
  }

  async function listen(
    client: NativeActionClient,
    scope: NativeActionScope,
    id: string,
    row: NativeActionRegistration,
    url?: string
  ) {
    let running = false;
    try {
      while (!scope.signal.aborted) {
        const result = await nativeSend(
          client,
          { type: 'wait', id },
          scope.signal
        );
        scope.check();
        if (result.status === 'renew') continue;
        if (result.status !== 'pressed') return;
        if (running) continue;
        running = true;
        // Keep the native lease alive while waiting for a user decision.
        trigger(scope, row, url)
          .then(
            () => {
              running = false;
            },
            error => {
              running = false;
              if (!(error instanceof PluginError && error.code === 'busy'))
                scope.close();
            }
          )
          .catch(scope.close);
      }
    } finally {
      scope.close();
    }
  }

  async function register(
    client: NativeActionClient,
    ws: WorkspaceInfo,
    row: NativeActionRegistration,
    signal?: AbortSignal,
    command?: { command: string; token: symbol },
    url?: string
  ): Promise<Handle | null> {
    const key = row.kind === 'badge' ? row.kind : row.kind + '/' + row.command;
    if (active.has(key)) throw conflict();
    if (active.size >= 4) throw limit();
    const scope = nativeActionScope(context, ws, actions, signal, command);
    const marker = new AbortController();
    const id = crypto.randomUUID();
    let registered = false;
    active.add(key);
    scope.track(() => {
      active.delete(key);
      marker.abort();
    });
    try {
      if (!(await support(client, scope.signal))[row.kind]) throw unavailable();
      await scope.start();
      const result = await confirmedChange<boolean>(
        context,
        scope.session,
        confirm,
        async () => ({
          proposal:
            row.kind === 'badge'
              ? { kind: 'native-action', action: 'badge', count: row.count }
              : commandProposal(row, url),
          authorize: scope.authorize,
          commit: async () => {
            scope.check();
            scope.track(() => {
              client.send({ type: 'release', id }).catch(() => {});
            });
            const result = await nativeSend(
              client,
              { type: 'bind', id, ...row },
              scope.signal
            );
            scope.check();
            if (result.status === 'conflict') throw conflict();
            if (result.status === 'limit') throw limit();
            if (result.status === 'closed') throw stale();
            if (result.status !== 'bound') throw unavailable();
            return true;
          },
        })
      );
      if (result === 'cancelled') return null;
      scope.check();
      registered = true;
      listen(client, scope, id, row, url).catch(scope.close);
      return Object.freeze({
        ...(url ? { url } : {}),
        signal: marker.signal,
        dispose: scope.close,
      });
    } finally {
      if (!registered) scope.close();
    }
  }

  return {
    availability,
    async requestAction(ws: WorkspaceInfo, input: z.infer<typeof request>) {
      check(actions);
      if (!native) throw unavailable();
      const { commandId: command, kind, signal } = parse(request, input);
      if (!host.ownsCommand(entry, command)) throw denied();
      const target = host.commandsOf(entry).find(item => item.id === command);
      const token = host.commandRegistration(command);
      const plugin = entry.manifest.id;
      const address = actionAddress(native.scheme, plugin, command);
      const title = target && actionTitle(target.title);
      if (
        !address ||
        !title ||
        !target ||
        !token ||
        target.editor ||
        scopeOf(target) !== 'app'
      )
        throw new PluginError(
          'invalid',
          'Select a registered application command'
        );
      return register(
        native,
        ws,
        { kind, command, plugin, title },
        signal,
        { command, token },
        kind === 'deepLink' ? address : undefined
      );
    },
    async requestBadge(ws: WorkspaceInfo, count: number, raw: Options = {}) {
      check(actions);
      if (!native) throw unavailable();
      const { signal } = parse(options, raw);
      return register(
        native,
        ws,
        { kind: 'badge', count: parse(z.number().int().min(1).max(99), count) },
        signal
      );
    },
    async requestSharedFile(ws: WorkspaceInfo, raw: Options = {}) {
      check(files);
      if (!native) throw unavailable();
      const { signal } = parse(options, raw);
      return receiveSharedFile(context, native, confirm, ws, signal);
    },
  };
}
