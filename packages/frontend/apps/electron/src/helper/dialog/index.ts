import { loadDBFile, saveDBFileAs, selectMarkdownSyncFolder } from './dialog';
import {
  commitWorkspaceBackup,
  discardWorkspaceBackup,
  selectWorkspaceBackup,
  workspaceArchivePage,
} from './workspace-backups';

export const dialogHandlers = {
  selectWorkspaceBackup,
  commitWorkspaceBackup,
  discardWorkspaceBackup,
  workspaceArchivePage,
  loadDBFile: async () => {
    return loadDBFile();
  },
  saveDBFileAs: async (universalId: string, name: string) => {
    return saveDBFileAs(universalId, name);
  },
  selectMarkdownSyncFolder: async () => {
    return selectMarkdownSyncFolder();
  },
};
