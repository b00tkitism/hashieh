import { useI18n } from '@affine/i18n';
import { useState } from 'react';

import type { Desktop } from './desktop-bridge';
import { catalogRoot, type CatalogServer } from './startup';

export type Perform = (operation: () => Promise<void>) => void;

export function TrustedServer({
  server,
  busy,
  perform,
}: {
  server: CatalogServer;
  busy: boolean;
  perform: Perform;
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
      location.reload();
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

export function DesktopInstall({
  api,
  busy,
  perform,
}: {
  api: Desktop;
  busy: boolean;
  perform: Perform;
}) {
  const t = useI18n();
  const [source, setSource] = useState('');
  const [hash, setHash] = useState('');
  const locationOrPath = source.trim();
  const digest = hash.trim();

  return (
    <fieldset className="ext-install" disabled={busy}>
      <legend>{t['com.affine.plugins.install-title']()}</legend>
      <p>{t['com.affine.plugins.install-warning']()}</p>
      <div className="ext-choices">
        {[false, true].map(folder => (
          <button
            key={String(folder)}
            onClick={() => {
              perform(async () => {
                const chosen = await api.choose(folder);
                if (chosen) {
                  setSource(chosen);
                  setHash('');
                }
              });
            }}
          >
            {folder
              ? t['com.affine.plugins.choose-folder']()
              : t['com.affine.plugins.choose-zip']()}
          </button>
        ))}
      </div>
      <input
        aria-label={t['com.affine.plugins.source']()}
        placeholder={t['com.affine.plugins.source-placeholder']()}
        value={source}
        onChange={event => setSource(event.target.value)}
      />
      <input
        aria-label={t['com.affine.plugins.digest']()}
        placeholder={t['com.affine.plugins.digest-placeholder']()}
        value={hash}
        onChange={event => setHash(event.target.value)}
      />
      <button
        className="ext-color"
        disabled={
          !locationOrPath || (/^https:\/\//i.test(locationOrPath) && !digest)
        }
        onClick={() => {
          perform(async () => {
            await api.install(locationOrPath, digest || undefined);
            location.reload();
          });
        }}
      >
        {t['com.affine.plugins.install']()}
      </button>
    </fieldset>
  );
}
