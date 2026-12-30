import { scoped } from './access-control';
import { type AccessContext, denied, unavailable } from './access-session';
import { PluginError } from './errors';
import type { WorkspaceInfo } from './workspace';
import {
  type InspectionOptions,
  inspectWorkspace,
} from './workspace-inspection';

function bytes(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw unavailable();
  return value;
}
function storage(state: {
  storageQuota: number;
  usedStorageQuota: number;
  blobLimit: number;
}) {
  const capacityBytes = bytes(state?.storageQuota);
  const usedBytes = bytes(state?.usedStorageQuota);
  const remainingBytes = Math.max(0, capacityBytes - usedBytes);
  const maxAttachmentBytes = bytes(state?.blobLimit);
  return { capacityBytes, usedBytes, remainingBytes, maxAttachmentBytes };
}

export function workspaceLimitsAPI(context: AccessContext) {
  return {
    storageLimits(ws: WorkspaceInfo, options: InspectionOptions = {}) {
      return inspectWorkspace(context, ws, 'limits', options, async session => {
        const { account, workspace } = await session.request(
          session.core.access.quotas
        );
        if (!account?.accountId) throw unavailable();
        if (account.accountId !== session.account?.id) throw denied();
        const { state } = scoped(session, workspace);
        if (
          typeof state?.usesOwnerQuota !== 'boolean' ||
          typeof state.readonly !== 'boolean'
        )
          throw unavailable();
        if (state.usesOwnerQuota && !state.ownerUserId) throw unavailable();
        const personal = storage(account.state);
        const shared = storage(state);
        if (
          state.usesOwnerQuota &&
          state.ownerUserId === account.accountId &&
          personal.usedBytes !== shared.usedBytes
        )
          throw new PluginError(
            'stale',
            'Storage usage changed during this read'
          );
        const result = {
          account: personal,
          workspace: {
            ...shared,
            sharesOwnerCapacity: state.usesOwnerQuota,
            readOnly: state.readonly,
          },
        };
        return () => result;
      });
    },
  };
}
