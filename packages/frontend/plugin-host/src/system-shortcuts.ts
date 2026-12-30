import { z } from 'zod';

import type { SystemShortcutIPC } from '../types/preload';
import { scoped } from './access-control';
import { type AccessContext, denied, openAccess } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import { shortcutLabel } from './keybindings';
import { abortable } from './lifetime';
import { scopeOf, type SystemBinding } from './shortcuts';
import { systemShortcutKey } from './system-shortcut-keys';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const grant = 'shortcuts.system';
const stale = () => new PluginError('stale', 'Review this shortcut again');
const unavailable = () =>
  new PluginError('unavailable', 'System shortcuts require the desktop app');
type Result = 'registered' | 'conflict' | 'cancelled';
type Active = SystemBinding & { id: string };
const maxBindings = 4;

export function systemShortcutsAPI(
  context: AccessContext,
  native: SystemShortcutIPC | undefined,
  confirm?: ConfirmChange
) {
  const { host, entry, check } = context;
  const { lifetime } = entry;
  const active = new Map<string, Active>();
  const pending = new Map<string, () => void>();
  const commandId = (id: unknown) => {
    check(grant);
    if (!native) throw unavailable();
    if (typeof id !== 'string' || !id || id.length > 200)
      throw new PluginError('invalid', 'Expected a command ID');
    if (!host.ownsCommand(entry, id)) throw denied();
    return id;
  };
  async function request(
    ws: WorkspaceInfo,
    command: string,
    keybinding: string,
    raw: z.infer<typeof options> = {}
  ): Promise<Result> {
    commandId(command);
    if (!native) throw unavailable();
    const ipc = native;
    const { signal } = parse(options, raw);
    signal?.throwIfAborted();
    const target = host.commandsOf(entry).find(item => item.id === command);
    const token = host.commandRegistration(command);
    if (
      !token ||
      !target ||
      target.editor ||
      scopeOf(target) !== 'app' ||
      !systemShortcutKey(keybinding)
    )
      throw new PluginError(
        'invalid',
        'Use an active app command and a supported shortcut'
      );
    const before = active.get(command);
    if (pending.size)
      throw new PluginError('busy', 'A shortcut is under review');
    if (!before && active.size >= maxBindings)
      throw new PluginError('limit', 'Too many desktop shortcuts');
    const { shortcuts } = host;
    if (
      shortcuts.reserved(keybinding) ||
      [...shortcuts.system.values()].some(
        item => item.keybinding === keybinding
      )
    )
      return 'conflict';
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      [grant],
      signal ? AbortSignal.any([end.signal, signal]) : end.signal,
      true
    );
    const { core } = session;
    const id = crypto.randomUUID();
    let registered = false;
    let sent = false;
    let closed = false;
    const stops: Array<() => void> = [];
    const binding: Active = {
      id,
      keybinding,
      dispose: () => sub.dispose(),
      reassign: async next => {
        if (active.get(command) !== binding) throw stale();
        return request({ id: session.workspace.id }, command, next, { signal });
      },
    };
    const close = () => binding.dispose();
    const sub = lifetime.add(() => {
      if (closed) return;
      closed = true;
      session.signal.removeEventListener('abort', close);
      end.abort(stale());
      for (const stop of stops) stop();
      session.dispose();
      if (sent) ipc({ type: 'release', id }).catch(() => {});
      if (active.get(command) === binding) active.delete(command);
      if (shortcuts.system.get(command) === binding) {
        shortcuts.system.delete(command);
        shortcuts.changed.emit();
      }
    }, 'system-shortcut');
    const checkLive = () => {
      session.validate();
      if (
        closed ||
        host.isShared ||
        host.binding.workspace !== session.workspace ||
        !host.ownsCommand(entry, command) ||
        host.commandRegistration(command) !== token
      )
        throw stale();
      if (!core.local && globalThis.navigator?.onLine === false)
        throw new PluginError('offline', 'Reconnect to use system shortcuts');
    };
    const authorize = async () => {
      checkLive();
      if (!core.local) {
        const { access } = scoped(
          session,
          await session.request(core.access.workspace)
        );
        if (
          access?.permissions?.Workspace_Read !== true ||
          access.permissions.Workspace_Sync !== true
        )
          throw denied();
      }
      checkLive();
    };
    const matches = () => {
      checkLive();
      if (
        active.get(command) !== before ||
        shortcuts.system.get(command) !== before
      )
        throw stale();
    };
    const listen = async () => {
      let running = false;
      try {
        while (!closed) {
          const reply = await ipc({ type: 'wait', id });
          if (closed) return;
          if (reply === 'renew') {
            checkLive();
            continue;
          }
          if (reply !== 'pressed') return;
          if (running || pending.has(command)) continue;
          await authorize();
          if (pending.has(command)) continue;
          if (active.get(command) !== binding || shortcuts.reserved(keybinding))
            return;
          // Handler identity was checked above, with no activation or other
          // yield before dispatch. One command runs at a time for this key.
          // Keep the native lease alive even if the command is waiting
          // on the user. Discard auto-repeat while it is still running.
          running = true;
          const done = () => {
            running = false;
          };
          host.runHandler(entry, command, []).then(done, done).catch(close);
        }
      } finally {
        close();
      }
    };
    pending.set(command, close);
    session.signal.addEventListener('abort', close, { once: true });
    try {
      checkLive();
      stops.push(
        host.commandRemoved.subscribe(key => {
          if (key === command) close();
        })
      );
      stops.push(
        shortcuts.changed.subscribe(() => {
          if (shortcuts.reserved(keybinding)) close();
        })
      );
      if (!core.local) {
        globalThis.addEventListener?.('offline', close);
        stops.push(() => globalThis.removeEventListener?.('offline', close));
        await session.request(
          async () =>
            new Promise<void>(ready => {
              const stop = core.access.watchAccess(
                'workspace.members.changed',
                close,
                close,
                {
                  ready,
                  offline: close,
                  // Uploads change accounting, not membership. Re-read access
                  // before approving a binding and before every dispatch.
                  quotaChanged: () => {},
                }
              );
              if (closed) stop();
              else stops.push(stop);
            })
        );
      }
      await authorize();
      matches();
      return await confirmedChange<Result>(
        context,
        session,
        confirm,
        async () => ({
          proposal: {
            kind: 'system-shortcut',
            command: { id: command, name: target.title },
            before: before ? shortcutLabel(before.keybinding) : null,
            after: shortcutLabel(keybinding),
          },
          authorize,
          commit: async () => {
            matches();
            if (shortcuts.reserved(keybinding)) return 'conflict';
            sent = true;
            const result = await abortable(
              session.signal,
              ipc({ type: 'bind', id, keybinding, replace: before?.id }).catch(
                () => {
                  throw unavailable();
                }
              )
            );
            checkLive();
            if (result === 'conflict') return 'conflict';
            if (result === 'closed') throw stale();
            if (result !== 'bound') throw unavailable();
            if (shortcuts.reserved(keybinding)) throw stale();
            registered = true;
            active.set(command, binding);
            shortcuts.system.set(command, binding);
            before?.dispose();
            listen().catch(() => {});
            shortcuts.changed.emit();
            return 'registered';
          },
        })
      );
    } finally {
      pending.delete(command);
      if (!registered) close();
    }
  }
  return {
    request,
    current: (command: string) => {
      commandId(command);
      return active.get(command)?.keybinding ?? null;
    },
    release: (command: string) => {
      commandId(command);
      pending.get(command)?.();
      active.get(command)?.dispose();
    },
  };
}
