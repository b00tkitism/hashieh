import type { ServersService } from '../../core/src/modules/cloud/services/servers';
import type { DesktopApiService } from '../../core/src/modules/desktop-api';
import type { WorkspacesService } from '../../core/src/modules/workspace/services/workspaces';
import { backupReview } from './desktop-backup-dialog';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

type Dialog = DesktopApiService['handler']['dialog'];
export type BackupRequest = Parameters<Dialog['selectWorkspaceBackup']>[0];
export type Offer = Awaited<ReturnType<Dialog['selectWorkspaceBackup']>>;
export type SelectedBackup = Extract<Offer, { status: 'selected' }>;
export type BackupPage = Awaited<ReturnType<Dialog['workspaceArchivePage']>>;
export type BackupArchive = BackupPage['items'][number];

export const unavailable = () =>
  new PluginError('unavailable', 'Desktop backups unavailable');
export const stale = () => new PluginError('stale', 'Review the backup again');

/** Keep the app's file choice in its helper process. The host can decline it
 * or commit it once. Nothing in this interface is exported to a consumer. */
export function createDesktopBackupAdapter({
  desktop,
  servers,
  workspaces,
  register,
  available,
  saved,
  name,
}: {
  desktop: DesktopApiService;
  servers: ServersService;
  workspaces: WorkspacesService;
  register: (id: string) => void;
  available: () => boolean;
  saved: () => boolean;
  name: () => string;
}) {
  const { dialog } = desktop.handler;
  const requireDialogs = () => {
    if (
      !dialog?.selectWorkspaceBackup ||
      !dialog.discardWorkspaceBackup ||
      !dialog.commitWorkspaceBackup ||
      !dialog.workspaceArchivePage
    )
      throw unavailable();
  };
  return {
    review: backupReview,
    watchAccounts(invalidate: () => void) {
      const current = servers.serversWithAccount$;
      const before = new Map(
        current.value.map(({ server, account }) => [server, account?.id])
      );
      const sub = current.subscribe(rows => {
        if (
          rows.length !== before.size ||
          rows.some(
            ({ server, account }) =>
              !before.has(server) || before.get(server) !== account?.id
          )
        )
          invalidate();
      });
      return () => sub.unsubscribe();
    },
    available,
    saved,
    name,
    requireDialogs,
    async page(offset: number) {
      const result = await dialog.workspaceArchivePage(offset);
      if (!Array.isArray(result?.items) || result.items.length > 12)
        throw unavailable();
      return result;
    },
    select: (request: BackupRequest) => dialog.selectWorkspaceBackup(request),
    discard: (token: string) => dialog.discardWorkspaceBackup(token),
    async commit(token: string, operation: BackupRequest['kind']) {
      const before = new Set(
        workspaces.list.workspaces$.value.map(item => item.id)
      );
      const result = await dialog.commitWorkspaceBackup(token);
      if (result.status === 'imported') {
        const { workspaceId } = result;
        if (
          operation === 'export' ||
          !validId(workspaceId) ||
          before.has(workspaceId) ||
          workspaces.list.workspaces$.value.some(
            row => row.id === workspaceId && row.flavour !== 'local'
          )
        )
          throw stale();
        register(workspaceId);
        workspaces.list.revalidate();
      }
      if (result.status === 'saved' && operation !== 'export') throw stale();
      return result;
    },
  };
}

export type DesktopBackupAdapter = ReturnType<
  typeof createDesktopBackupAdapter
>;
