import { IconButton, Menu, MenuItem } from '@affine/component';
import { AttachmentActionItems } from '@affine/core/components/plugin-menu/attachment';
import { useI18n } from '@affine/i18n';
import { usePluginAttachmentActions } from '@affine-ext/host';
import type { AttachmentBlockModel } from '@blocksuite/affine/model';
import {
  //EditIcon,
  LocalDataIcon,
  MoreHorizontalIcon,
  ZoomDownIcon,
  ZoomUpIcon,
} from '@blocksuite/icons/rc';
import clsx from 'clsx';
import { useState } from 'react';

import { download } from './utils';
import * as styles from './viewer.css';

const items = [
  /*
  {
    name: 'Rename',
    icon: <EditIcon />,
    action(_model: AttachmentBlockModel) {},
  },
  */
  {
    name: 'Download',
    icon: <LocalDataIcon />,
    action: download,
  },
];

export const MenuItems = ({ model }: { model: AttachmentBlockModel }) =>
  items.map(({ name, icon, action }) => (
    <MenuItem
      key={name}
      onClick={() => {
        action(model).catch(console.error);
      }}
      prefixIcon={icon}
    >
      {name}
    </MenuItem>
  ));

export interface TitlebarProps {
  model: AttachmentBlockModel;
  name: string;
  ext: string;
  size: string;
  zoom?: number;
  previewRequestId?: string;
}

export const Titlebar = ({
  model,
  name,
  ext,
  size,
  zoom = 100,
  previewRequestId,
}: TitlebarProps) => {
  const [openMenu, setOpenMenu] = useState(false);
  const actions = usePluginAttachmentActions(model, previewRequestId);
  const label = useI18n()['com.affine.plugins.attachment-actions']();

  return (
    <div className={styles.titlebar}>
      <div className={styles.titlebarChild}>
        <div className={styles.titlebarName}>
          <div>{name}</div>
          <span>.{ext}</span>
        </div>
        <div>{size}</div>
        {!previewRequestId && (
          <IconButton
            icon={<LocalDataIcon />}
            onClick={() => {
              download(model).catch(console.error);
            }}
          />
        )}
        {(!previewRequestId || actions.length > 0) && (
          <Menu
            items={
              <>
                {!previewRequestId && <MenuItems model={model} />}
                <AttachmentActionItems actions={actions} />
              </>
            }
            rootOptions={{
              open: openMenu,
              onOpenChange: setOpenMenu,
            }}
            contentOptions={{
              side: 'bottom',
              align: 'center',
              avoidCollisions: false,
            }}
          >
            <IconButton
              data-testid="attachment-actions"
              aria-label={label}
              tooltip={label}
              icon={<MoreHorizontalIcon />}
            />
          </Menu>
        )}
      </div>
      <div
        className={clsx([
          styles.titlebarChild,
          'zoom',
          {
            show: false,
          },
        ])}
      >
        <IconButton icon={<ZoomDownIcon />}></IconButton>
        <div>{zoom}%</div>
        <IconButton icon={<ZoomUpIcon />}></IconButton>
      </div>
    </div>
  );
};
