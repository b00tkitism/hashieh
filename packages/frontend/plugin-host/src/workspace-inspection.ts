import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { parse, PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
export type InspectionOptions = z.infer<typeof options>;
type Role = 'owner' | 'admin' | 'collaborator' | 'external';
type Rights = { role: Role; canEdit: boolean };
type Inspection =
  | 'profile'
  | 'settings'
  | 'limits'
  | {
      integration: 'calendar.read' | 'settings.open' | 'integrations.read';
      local?: boolean;
    };

const stale = () => new PluginError('stale', 'Read this workspace again');
const offline = () =>
  new PluginError('offline', 'Reconnect to read workspace information');

async function rights(
  session: AccessSession,
  mode: Inspection
): Promise<Rights> {
  if (session.core.local) return { role: 'owner', canEdit: true };
  const { access } = scoped(
    session,
    await session.request(session.core.access.workspace)
  );
  const { permissions, role } = access ?? {};
  if (!['Owner', 'Admin', 'Collaborator', 'External'].includes(role))
    throw unavailable();
  if (
    permissions?.Workspace_Read !== true ||
    permissions?.Workspace_Sync !== true
  )
    throw denied();
  if (mode !== 'limits' && permissions.Workspace_Settings_Read !== true)
    throw denied();
  const canEdit =
    role === 'Owner' && permissions.Workspace_Settings_Update === true;
  if (mode === 'settings' && !canEdit) throw denied();
  return { role: role.toLowerCase() as Role, canEdit };
}

/** The live subscription covers the gap between the first authorization
 * and the final reply. A change to workspace policy or membership cancels
 * this read. Ordinary quota notifications only invalidate a quota sample. */
export async function inspectWorkspace<T>(
  context: AccessContext,
  ws: WorkspaceInfo,
  mode: Inspection,
  raw: InspectionOptions,
  prepare: (
    session: AccessSession,
    access: Rights
  ) => Promise<(check: () => void) => T>
): Promise<T> {
  const { signal } = parse<InspectionOptions>(options, raw);
  const end = new AbortController();
  const pending = signal ? AbortSignal.any([end.signal, signal]) : end.signal;
  const session = openAccess(
    context,
    ws,
    typeof mode === 'object'
      ? [mode.integration]
      : mode === 'limits'
        ? ['storage.limits']
        : mode === 'settings'
          ? ['workspaces.profile', 'settings.open']
          : ['workspaces.profile'],
    pending,
    typeof mode === 'object' ? mode.local === true : mode !== 'limits'
  );
  const { core, workspace } = session;
  const check = () => {
    session.validate();
    if (context.host.binding.workspace !== workspace || context.host.isShared)
      throw denied();
    if (!core.local && globalThis.navigator?.onLine === false) throw offline();
  };
  let stop: (() => void) | undefined;
  let stopQuotas: (() => void) | undefined;
  let revision = 0;
  const disconnected = () => end.abort(offline());
  try {
    return await bounded(async () => {
      check();
      if (!core.local) {
        globalThis.addEventListener?.('offline', disconnected);
        if (mode === 'limits') {
          await session.request(
            async () =>
              new Promise<void>(ready => {
                stopQuotas = core.access.watchQuotas(
                  ready,
                  () => {
                    revision++;
                  },
                  disconnected
                );
              })
          );
        }
        await session.request(
          async () =>
            new Promise<void>(ready => {
              stop = core.access.watchAccess(
                mode === 'limits' || typeof mode === 'object'
                  ? 'workspace.members.changed'
                  : 'workspace.config.changed',
                () => end.abort(stale()),
                () => end.abort(denied()),
                {
                  ready,
                  offline: disconnected,
                  quotaChanged: () => {
                    revision++;
                  },
                }
              );
            })
        );
      }
      for (let i = 0; i < 3; i++) {
        check();
        const before = revision;
        const approved = await rights(session, mode);
        check();
        const deliver = await abortable(
          session.signal,
          prepare(session, approved)
        );
        check();
        const fresh = await rights(session, mode);
        check();
        if (fresh.role !== approved.role || fresh.canEdit !== approved.canEdit)
          throw stale();
        if (mode === 'limits' && before !== revision) continue;
        return deliver(check);
      }
      throw stale();
    }, 20000);
  } finally {
    end.abort();
    stop?.();
    stopQuotas?.();
    if (!core.local) globalThis.removeEventListener?.('offline', disconnected);
    session.dispose();
  }
}
