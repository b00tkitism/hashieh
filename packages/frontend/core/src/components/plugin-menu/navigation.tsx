import { IconButton, Menu, MenuItem, MobileMenu } from '@affine/component';
import { useI18n } from '@affine/i18n';
import { usePluginContextActions } from '@affine-ext/host';
import { MoreHorizontalIcon } from '@blocksuite/icons/rc';

type Actions = ReturnType<typeof usePluginContextActions>;

function Items({ items }: { items: Actions }) {
  return (
    <>
      {items.map(item => (
        <MenuItem
          key={item.id}
          block
          onSelect={item.run}
          data-testid={'plugin-context-' + item.id}
        >
          {item.title}
        </MenuItem>
      ))}
    </>
  );
}

export function NavigationMenuItems({
  menu,
  id,
}: {
  menu: 'tag' | 'collection' | 'folder' | 'sidebar';
  id: string;
}) {
  const items = usePluginContextActions(menu, id);
  return items.length ? <Items items={items} /> : null;
}

export function SidebarSectionMenu({
  section,
  title,
}: {
  section: string;
  title: string;
}) {
  const items = usePluginContextActions('sidebar', section);
  const t = useI18n();
  if (!items.length) return null;
  const label = t['com.affine.plugins.menu-section']({ name: title });
  const trigger = (
    <IconButton
      size={BUILD_CONFIG.isMobileEdition ? '24' : '16'}
      aria-label={label}
      tooltip={label}
      data-testid={'plugin-section-menu-' + section}
      icon={<MoreHorizontalIcon />}
    />
  );
  // Capture a new native menu on each opening, including repeated use.
  const actions = <NavigationMenuItems menu="sidebar" id={section} />;
  return BUILD_CONFIG.isMobileEdition ? (
    <MobileMenu items={actions}>{trigger}</MobileMenu>
  ) : (
    <Menu items={actions}>{trigger}</Menu>
  );
}
