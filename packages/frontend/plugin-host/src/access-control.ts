import {
  type AccessContext,
  type AccessSession,
  denied,
  observeAccess,
  readAccess,
  unavailable,
} from './access-session';
import { PluginError } from './errors';
import { person } from './people';
import type { WorkspaceInfo } from './workspace';

const actions = {
  Workspace_Read: 'read',
  Workspace_Users_Read: 'readMembers',
  Workspace_Users_Manage: 'manageMembers',
  Workspace_Administrators_Manage: 'manageAdministrators',
  Workspace_Blobs_Manage: 'manageFiles',
  Workspace_Blobs_Upload: 'uploadFiles',
  Workspace_Copilot: 'useAI',
  Workspace_CreateDoc: 'createDoc',
  Workspace_Delete: 'deleteWorkspace',
  Workspace_Organize_Read: 'readOrganization',
  Workspace_Payment_Manage: 'manageBilling',
  Workspace_Preview: 'preview',
  Workspace_Properties_Create: 'createProperties',
  Workspace_Properties_Delete: 'deleteProperties',
  Workspace_Properties_Read: 'readProperties',
  Workspace_Properties_Update: 'updateProperties',
  Workspace_Settings_Read: 'readSettings',
  Workspace_Settings_Update: 'updateSettings',
  Workspace_Sync: 'sync',
  Workspace_TransferOwner: 'transferOwnership',
} as const;

function roleOf(value: string) {
  switch (value) {
    case 'Owner':
      return 'owner' as const;
    case 'Admin':
      return 'admin' as const;
    case 'Collaborator':
      return 'collaborator' as const;
    case 'External':
      return 'external' as const;
    default:
      throw unavailable();
  }
}

/** The socket may still be attached to a previous login while switching users. */
export function scoped<T extends { accountId: string; workspaceId: string }>(
  session: AccessSession,
  response: T
) {
  if (!response?.workspaceId || !response.accountId) throw unavailable();
  if (
    response.accountId !== session.account?.id ||
    response.workspaceId !== session.workspace.id
  )
    throw denied();
  return response;
}

async function current(session: AccessSession) {
  const { access: snapshot } = scoped(
    session,
    await session.request(session.core.access.workspace)
  );
  if (!snapshot?.permissions) throw unavailable();
  if (snapshot.permissions.Workspace_Read !== true) throw denied();
  return {
    role: roleOf(snapshot.role),
    allowed: Object.entries(actions).flatMap(([key, action]) =>
      snapshot.permissions[key] === true ? [action] : []
    ),
  };
}

type Options = { signal?: AbortSignal };
type MemberOptions = Options & { offset?: number; limit?: number };
const memberAccess = ['access.read', 'members.read'] as const;

export function accessAPI(context: AccessContext) {
  return {
    workspace(ws: WorkspaceInfo, options?: Options) {
      return readAccess(context, ws, ['access.read'], options?.signal, current);
    },
    policy(ws: WorkspaceInfo, options?: Options) {
      return readAccess(
        context,
        ws,
        ['access.read'],
        options?.signal,
        async session => {
          const rights = await current(session);
          if (!rights.allowed.includes('readSettings')) throw denied();
          const { config: policy } = scoped(
            session,
            await session.request(session.core.access.policy)
          );
          if (
            !policy ||
            typeof policy.enableSharing !== 'boolean' ||
            typeof policy.enableAi !== 'boolean' ||
            typeof policy.enableUrlPreview !== 'boolean'
          )
            throw unavailable();
          return {
            publicSharing: policy.enableSharing,
            ai: policy.enableAi,
            urlPreview: policy.enableUrlPreview,
          };
        }
      );
    },
    onDidChangePolicy(ws: WorkspaceInfo, fn: () => void) {
      return observeAccess(
        context,
        ws,
        ['access.read'],
        'access.onDidChangePolicy',
        fn,
        ({ core }, changed, end) =>
          core.access.watchAccess('workspace.config.changed', changed, end)
      );
    },
    openPolicySettings(ws: WorkspaceInfo, options?: Options) {
      return readAccess(
        context,
        ws,
        ['access.read'],
        options?.signal,
        async session => {
          const rights = await current(session);
          if (
            rights.role !== 'owner' ||
            !rights.allowed.includes('readSettings') ||
            !rights.allowed.includes('updateSettings')
          )
            throw denied();
          session.validate();
          let opened: boolean;
          try {
            opened = session.core.access.openPolicySettings();
          } catch {
            throw unavailable();
          }
          if (!opened)
            throw new PluginError('busy', 'Close the current settings first');
        }
      );
    },
    async members(ws: WorkspaceInfo, options?: MemberOptions) {
      const { limit = 50, offset = 0, signal } = options ?? {};
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        !Number.isInteger(offset) ||
        offset < 0 ||
        offset > 2147483647 - limit
      ) {
        throw new PluginError(
          'invalid',
          'Expected a non-negative offset and a limit from 1 to 100'
        );
      }
      return readAccess(context, ws, memberAccess, signal, async session => {
        if (!(await current(session)).allowed.includes('readMembers'))
          throw denied();
        const page = scoped(
          session,
          await session.request(inner =>
            session.core.access.members(offset, limit, inner)
          )
        );
        if (
          !Array.isArray(page?.members) ||
          page.members.length > limit ||
          typeof page.hasMore !== 'boolean' ||
          (page.hasMore && page.members.length !== limit)
        )
          throw unavailable();
        const items = page.members.map(row => {
          if (
            !row ||
            typeof row.id !== 'string' ||
            !row.id ||
            typeof row.name !== 'string' ||
            (row.avatarUrl != null && typeof row.avatarUrl !== 'string')
          )
            throw unavailable();
          return {
            ...person({
              id: row.id,
              name: row.name,
              avatarUrl: row.avatarUrl ?? undefined,
            }),
            role: roleOf(row.role),
          };
        });
        const nextOffset = offset + page.members.length;
        return { items, ...(page.hasMore ? { nextOffset } : {}) };
      });
    },
    onDidChangeRoles(ws: WorkspaceInfo, fn: () => void) {
      return observeAccess(
        context,
        ws,
        memberAccess,
        'access.onDidChangeRoles',
        fn,
        ({ core }, changed, end) =>
          core.access.watchAccess('workspace.members.changed', changed, end)
      );
    },
  };
}
