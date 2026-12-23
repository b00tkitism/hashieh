import { I18n } from '@affine/i18n';

import type { PermissionRequest } from './grants';
import { Lifetime } from './lifetime';
import { permissionQuestion } from './permissions';
import { ui } from './ui';

/** Closing the question without an answer refuses. */
export async function askPermission({
  plugin,
  permission,
  signal,
}: PermissionRequest) {
  const { name } = plugin;
  // The host asks, so the question does not count as a panel of the plugin.
  const lifetime = new Lifetime();
  try {
    return await ui(lifetime).confirm({
      title: permission.startsWith('net:')
        ? I18n['com.affine.plugins.permission.server']({
            name,
            host: permission.slice('net:'.length),
          })
        : I18n['com.affine.plugins.permission.capability']({ name }),
      message: permissionQuestion(plugin, permission),
      confirmLabel: I18n['com.affine.plugins.permission.allow'](),
      cancelLabel: I18n['com.affine.plugins.permission.refuse'](),
      // Enter must not allow what nobody has read.
      danger: true,
      signal,
    });
  } finally {
    lifetime.dispose();
  }
}
