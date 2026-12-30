import { MobileMenu, MobileMenuItem } from '@affine/component/ui/menu';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import { usePluginMobileActions } from '@affine-ext/host';
import { MultiSelectIcon, PlusIcon } from '@blocksuite/icons/rc';
import { useService } from '@toeverything/infra';
import { useEffect, useState } from 'react';

import { tabItem } from './app-tabs/styles.css';
import * as styles from './plugin-actions.css';

type Items = ReturnType<typeof usePluginMobileActions>;

const Label = ({ item }: { item: Items[number] }) => (
  <span className={styles.label}>
    <bdi>{item.title}</bdi>
    <bdi className={styles.owner}>{item.owner}</bdi>
  </span>
);

export function MobileActionItems({
  items,
  label,
}: {
  items: Items;
  label: string;
}) {
  if (!items.length) return null;
  return (
    <div role="group" aria-label={label} className={styles.items}>
      {items.map(item => (
        <MobileMenuItem
          key={item.key}
          disabled={item.disabled}
          data-mobile-action={item.key}
          onSelect={item.run}
        >
          <Label item={item} />
        </MobileMenuItem>
      ))}
    </div>
  );
}

export function MobileNavigationActions() {
  const t = useI18n();
  const { workspace } = useService(WorkspaceService);
  const items = usePluginMobileActions('navigation', workspace.id);
  if (!items.length) return null;
  return (
    <nav
      className={styles.shortcuts}
      aria-label={t['com.affine.plugins.mobile-navigation']()}
    >
      {items.map(item => (
        <button
          type="button"
          className={styles.shortcut}
          key={item.key}
          data-mobile-action={item.key}
          disabled={item.disabled}
          onClick={item.run}
        >
          <Label item={item} />
        </button>
      ))}
    </nav>
  );
}

export function MobileActionMenu({
  surface,
  docId,
}: {
  surface: 'quick-create' | 'selection';
  docId?: string;
}) {
  const t = useI18n();
  const { workspace } = useService(WorkspaceService);
  const actions = usePluginMobileActions(surface, workspace.id, docId);
  const [captured, setCaptured] = useState<Items>();
  const selection = surface === 'selection';
  const label = selection
    ? t['com.affine.plugins.mobile-selection']()
    : t['com.affine.plugins.mobile-create']();
  // Keep the exact targets chosen at opening. A new selection cannot inherit
  // an old sheet, even if the same commands also apply to it.
  const items = captured?.filter(item => item.valid()) ?? actions;
  const stale = !!captured && !items.length;
  useEffect(() => {
    if (stale) setCaptured(undefined);
  }, [stale]);
  if (!items.length) return null;
  const menu = (
    <MobileMenu
      title={label}
      rootOptions={{
        open: !!captured,
        onOpenChange: open => setCaptured(open ? actions : undefined),
      }}
      items={<MobileActionItems items={items} label={label} />}
    >
      <button
        className={styles.trigger}
        type="button"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={!!captured}
        data-mobile-actions={surface}
        onPointerDown={event => {
          if (selection) event.preventDefault();
        }}
      >
        {selection ? <MultiSelectIcon /> : <PlusIcon />}
      </button>
    </MobileMenu>
  );
  return selection ? (
    menu
  ) : (
    <li role="presentation" className={tabItem}>
      {menu}
    </li>
  );
}
