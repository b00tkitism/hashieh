import { useI18n } from '@affine/i18n';
import { useFramework } from '@toeverything/infra';
import { useEffect, useState } from 'react';

import type { Host } from './host';
import type { Perform } from './plugin-install';

/** The server of this page, or those that the app is signed in to. */
async function usedServers(
  runtime: Host,
  framework: ReturnType<typeof useFramework>
) {
  if (runtime.account !== undefined) {
    return [location.origin];
  }
  const cloud = await import('../../core/src/modules/cloud');
  return framework
    .get(cloud.ServersService)
    .servers$.value.filter(
      ({ scope }) => scope.get(cloud.AuthService).session.account$.value
    )
    .map(({ baseUrl }) => baseUrl);
}

/**
 * Without a catalog, offer that of a server which the user uses already. Only
 * its list is read, and nothing of it is kept before the button is pressed.
 */
export function ServerStore({
  runtime,
  busy,
  perform,
  reload,
}: {
  runtime: Host;
  busy: boolean;
  perform: Perform;
  reload: () => Promise<unknown>;
}) {
  const t = useI18n();
  const framework = useFramework();
  const { server } = runtime;
  const [catalogs, setCatalogs] = useState<string[]>([]);
  useEffect(() => {
    if (!server || server.value) {
      return;
    }
    let active = true;
    const find = async () => {
      const servers = await usedServers(runtime, framework);
      const found = await Promise.all(
        // Most often this server has no catalog, or cannot be reached.
        servers.map(address => server.offered(address).catch(() => undefined))
      );
      if (active) {
        setCatalogs(found.filter(root => root !== undefined));
      }
    };
    find().catch(console.warn);
    return () => {
      active = false;
    };
  }, [framework, runtime, server]);
  const offers = catalogs.map(root => {
    const { host } = new URL(root);
    return (
      <div key={root} className="ext-line" data-server-store>
        <p>{t['com.affine.plugins.store.offer']({ host })}</p>
        <button
          className="ext-color"
          disabled={busy}
          onClick={() =>
            perform(async () => {
              await server?.save(root);
              await reload();
            })
          }
        >
          {t['com.affine.plugins.store.use']({ host })}
        </button>
      </div>
    );
  });
  // It comes after the page, so a screen reader is told about it.
  return <div role="status">{offers}</div>;
}
