import { IconButton, Menu, MenuItem } from '@affine/component';
import { useI18n } from '@affine/i18n';
import { usePluginAttachmentActions } from '@affine-ext/host';
import type { ImageBlockModel } from '@blocksuite/affine/model';
import { MoreHorizontalIcon } from '@blocksuite/icons/rc';

export const AttachmentActionItems = ({
  actions,
}: {
  actions: ReturnType<typeof usePluginAttachmentActions>;
}) =>
  actions.map(({ id, title, run }) => (
    <MenuItem key={id} block onSelect={run} data-testid={`plugin-menu-${id}`}>
      {title}
    </MenuItem>
  ));

export const ImageAttachmentActions = ({
  model,
  previewRequestId,
}: {
  model: ImageBlockModel;
  previewRequestId?: string;
}) => {
  const actions = usePluginAttachmentActions(model, previewRequestId);
  const t = useI18n();
  if (!actions.length) return null;
  const label = t['com.affine.plugins.attachment-actions']();
  return (
    <Menu items={<AttachmentActionItems actions={actions} />}>
      <IconButton
        data-testid="image-attachment-actions"
        aria-label={label}
        tooltip={label}
        icon={<MoreHorizontalIcon />}
      />
    </Menu>
  );
};
