import type { useConfirmModal } from '@affine/component';
import type { useI18n } from '@affine/i18n';

/**
 * Ask whether a ZIP should carry the data that plugins keep for the whole
 * workspace. Closing the dialog in any way means no.
 */
export function askWorkspaceData(
  openConfirmModal: ReturnType<typeof useConfirmModal>['openConfirmModal'],
  action: 'export' | 'import',
  t: ReturnType<typeof useI18n>
) {
  const exporting = action === 'export';
  return new Promise<boolean>(resolve => {
    openConfirmModal({
      title: exporting
        ? t['com.affine.plugins.workspace-data.export-title']()
        : t['com.affine.plugins.workspace-data.import-title'](),
      description: exporting
        ? t['com.affine.plugins.workspace-data.export-message']()
        : t['com.affine.plugins.workspace-data.import-message'](),
      confirmText: exporting
        ? t['com.affine.plugins.workspace-data.include']()
        : t['com.affine.plugins.workspace-data.add'](),
      cancelText: exporting
        ? t['com.affine.plugins.workspace-data.page-only']()
        : t['com.affine.plugins.workspace-data.skip'](),
      // Sharing private data by accident is worse than an extra click.
      autoFocusConfirm: false,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
      onOpenChange: open => {
        if (!open) {
          resolve(false);
        }
      },
    });
  });
}
