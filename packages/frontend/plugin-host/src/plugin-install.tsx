import { useI18n } from '@affine/i18n';
import { useState } from 'react';

import { connectDeveloper, readDeveloper, writeDeveloper } from './dev-mode';
import type { Host } from './host';
import { catalogRoot, type CatalogServer } from './startup';

export type Perform = (operation: () => Promise<void>) => void;

/** Load from a server on this device while writing a plugin. */
export function DeveloperMode({
  runtime,
  busy,
  perform,
}: {
  runtime: Host;
  busy: boolean;
  perform: Perform;
}) {
  const t = useI18n();
  const developer = readDeveloper(runtime.storage);
  const [address, setAddress] = useState(
    developer?.root ?? 'http://127.0.0.1:8791/'
  );
  const connect = () =>
    perform(async () => {
      if (await connectDeveloper(runtime, address)) {
        await runtime.unsavedWork.reload();
      }
    });
  return (
    <fieldset className="ext-install" disabled={busy}>
      <legend>{t['com.affine.plugins.developer.title']()}</legend>
      <p>{t['com.affine.plugins.developer.help']()}</p>
      <label>
        {t['com.affine.plugins.developer.address']()}{' '}
        <input
          type="url"
          value={address}
          onChange={event => setAddress(event.target.value)}
        />
      </label>
      <div className="ext-choices">
        <button disabled={!address.trim()} onClick={connect}>
          {t['com.affine.plugins.developer.connect']()}
        </button>
        {developer && (
          <button
            onClick={() =>
              perform(async () => {
                writeDeveloper(runtime.storage);
                await runtime.unsavedWork.reload();
              })
            }
          >
            {t['com.affine.plugins.developer.leave']()}
          </button>
        )}
      </div>
    </fieldset>
  );
}

export function TrustedServer({
  server,
  busy,
  perform,
  reload,
}: {
  server: CatalogServer;
  busy: boolean;
  perform: Perform;
  reload: () => Promise<unknown>;
}) {
  const t = useI18n();
  const [address, setAddress] = useState(server.value);

  function save(value: string) {
    perform(async () => {
      if (value) {
        const root = catalogRoot(value);
        if (!root) {
          throw new Error(t['com.affine.plugins.server-invalid']());
        }
        if (
          !confirm(t['com.affine.plugins.server-confirm']({ origin: root }))
        ) {
          return;
        }
      }
      await server.save(value);
      await reload();
    });
  }
  return (
    <fieldset className="ext-install" disabled={busy}>
      <legend>{t['com.affine.plugins.server-title']()}</legend>
      <p>{t['com.affine.plugins.server-help']()}</p>
      <label>
        {t['com.affine.plugins.origin']()}{' '}
        <input
          type="url"
          placeholder="https://example.org/plugins/"
          value={address}
          onChange={event => setAddress(event.target.value)}
        />
      </label>
      <div className="ext-choices">
        <button
          className="ext-color"
          disabled={!address.trim()}
          onClick={() => save(address.trim())}
        >
          {t['com.affine.plugins.save-reload']()}
        </button>
        {server.value && (
          <button onClick={() => save('')}>
            {t['com.affine.plugins.disconnect']()}
          </button>
        )}
      </div>
    </fieldset>
  );
}
