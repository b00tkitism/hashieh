import { useI18n } from '@affine/i18n';

import { errorText } from './errors';
import type { Host } from './host';
import { permissionQuestion } from './permissions';
import type { Entry } from './plugin';
import { notify } from './ui';

/** What the user allowed a plugin after its installation, to change it. */
export function PluginGrants({
  runtime,
  entry,
}: {
  runtime: Host;
  entry: Entry;
}) {
  const t = useI18n();
  const grants = runtime.grants.list(entry);
  if (!grants.length) {
    return null;
  }
  return (
    <fieldset className="ext-grants">
      <legend>{t['com.affine.plugins.permission.optional']()}</legend>
      {grants.map(({ permission, allowed }) => (
        <label key={permission}>
          <input
            type="checkbox"
            checked={allowed}
            onChange={() => {
              try {
                runtime.grants.set(entry, [permission], !allowed);
              } catch (error) {
                notify(errorText(error));
              }
            }}
          />{' '}
          {permission.startsWith('net:') ? (
            <bdi>{permission.slice('net:'.length)}</bdi>
          ) : (
            permissionQuestion(entry.manifest, permission)
          )}
        </label>
      ))}
    </fieldset>
  );
}
