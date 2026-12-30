import { I18n } from '@affine/i18n';

import { copyWorkspaceData, deleteWorkspaceData } from './local-scope';
import { deleteLocalRecords } from './record-workspaces';
import { notify } from './ui';

export { cancelRecordMove } from './record-workspaces';

// AFFiNE calls these in every build, because plugin data outlives the plugins
// and the plugin host.

export async function copyPluginData(
  from: string,
  to: string,
  account: string
) {
  try {
    await copyWorkspaceData(from, to, account);
    return true;
  } catch (error) {
    console.error('Could not copy plugin data to the new workspace', error);
    notify(I18n['com.affine.plugins.unsaved.not-moved'](), {
      kind: 'error',
      durationMs: null,
    });
    return false;
  }
}

export async function deletePluginData(workspace: string, local = false) {
  try {
    await Promise.all([
      deleteWorkspaceData(workspace),
      local && deleteLocalRecords(workspace),
    ]);
  } catch (error) {
    // The workspace itself is gone. What is left is only unused space.
    console.warn('Could not delete plugin data', error);
  }
}
