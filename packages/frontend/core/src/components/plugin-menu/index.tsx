import { IconButton, MenuItem, MenuSeparator } from '@affine/component';
import { usePluginMenu } from '@affine-ext/host';

type PluginMenuProps = {
  menu: Parameters<typeof usePluginMenu>[0];
  docIds: string[];
};

/** Plugin commands for one of AFFiNE's menus, or nothing. */
export const PluginMenuItems = ({
  menu,
  docIds,
  separator,
  className,
}: PluginMenuProps & {
  /** Set the items apart from those before or after them. */
  separator?: 'before' | 'after';
  className?: string;
}) => {
  const items = usePluginMenu(menu, docIds);
  if (!items.length) {
    return null;
  }
  return (
    <>
      {separator === 'before' ? <MenuSeparator /> : null}
      {items.map(({ id, title, glyph, disabled, run }) => (
        <MenuItem
          key={id}
          block
          className={className}
          prefixIcon={glyph}
          disabled={disabled}
          onSelect={run}
          data-testid={`plugin-menu-${id}`}
        >
          {title}
        </MenuItem>
      ))}
      {separator === 'after' ? <MenuSeparator /> : null}
    </>
  );
};

export const PluginMenuButtons = ({
  menu,
  docIds,
  size,
  onRun,
}: PluginMenuProps & { size?: '20' | '24'; onRun?: () => void }) =>
  usePluginMenu(menu, docIds).map(({ id, title, glyph, disabled, run }) => (
    <IconButton
      key={id}
      size={size}
      icon={glyph}
      tooltip={title}
      aria-label={title}
      disabled={disabled}
      onClick={() => {
        run();
        onRun?.();
      }}
      data-testid={`plugin-menu-${id}`}
    />
  ));
