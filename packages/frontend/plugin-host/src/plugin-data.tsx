import { useI18n } from '@affine/i18n';
import { useEffect, useState } from 'react';

import type { Host } from './host';
import { pluginsWithData } from './purge';
import { openPluginData } from './purge-dialog';
import { localRecordOwners } from './structured-records-local';

// It is gone for everyone in the workspace, so this is for owners and admins.
const mayDelete = ({ binding }: Host) =>
  !!binding.workspace &&
  binding.canWriteWorkspace &&
  binding.canManageWorkspace;

/** Offers to delete what a plugin that is off left in the workspace. */
export function PluginDataButton({
  runtime,
  id,
  name,
}: {
  runtime: Host;
  id: string;
  name: string;
}) {
  const t = useI18n();
  return (
    mayDelete(runtime) && (
      <button
        className="ext-data"
        aria-label={t['com.affine.plugins.data.title']({ name })}
        onClick={() => openPluginData(runtime, id, name)}
      >
        {t['com.affine.plugins.data']()}…
      </button>
    )
  );
}

/** The same for plugins that the catalog no longer has, by their ID. */
export function UnlistedPluginData({ runtime }: { runtime: Host }) {
  const t = useI18n();
  const { workspace } = runtime.binding;
  const [owners, setOwners] = useState<{
    workspace: typeof workspace;
    ids: string[];
  }>();
  useEffect(() => {
    if (workspace?.flavour !== 'local' || !mayDelete(runtime)) return;
    let active = true;
    localRecordOwners(workspace.id).then(
      ids => {
        if (active) setOwners({ workspace, ids });
      },
      () => undefined
    );
    return () => {
      active = false;
    };
  }, [workspace, runtime]);
  if (!workspace || !mayDelete(runtime)) {
    return null;
  }
  const ids = [
    ...new Set([
      ...pluginsWithData(workspace.rootYDoc),
      ...(owners?.workspace === workspace ? owners.ids : []),
    ]),
  ].filter(id => !runtime.entries.has(id));
  return (
    ids.length > 0 && (
      <section>
        <h4>{t['com.affine.plugins.data.unlisted']()}</h4>
        {ids.map(id => (
          <div className="ext-line" key={id}>
            <code dir="ltr">{id}</code>
            <PluginDataButton runtime={runtime} id={id} name={id} />
          </div>
        ))}
      </section>
    )
  );
}
