import { useI18n } from '@affine/i18n';
import { useState } from 'react';

import { isDeployment } from './deployment-mode';
import { errorText } from './errors';
import type { Host } from './host';
import type { Entry } from './plugin';
import { settingsStyle } from './settings-style';
import { restartWithPlugins } from './startup';

/** The plugin settings while plugins are off. Nothing here loads their code. */
export function SafeModeSettings({ runtime }: { runtime: Host }) {
  const t = useI18n();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  if (isDeployment()) return null;
  const { server, errors } = runtime;
  const entries = [...runtime.entries.values()].filter(
    ({ source }) => source.installed || source.recorded
  );
  const loading = runtime.revision === 0;

  function perform(operation: () => Promise<void>) {
    setBusy(true);
    setIssue('');
    operation()
      .catch(error => setIssue(errorText(error)))
      .finally(() => setBusy(false));
  }

  function toggle(entry: Entry) {
    const { id, name } = entry.manifest;
    const dependents = runtime.dependents(id).map(item => item.manifest.name);
    const enable = !runtime.isOn(entry);
    if (
      !enable &&
      dependents.length &&
      !confirm(
        t['com.affine.plugins.disable-dependents']({
          name,
          dependents: dependents.join(', '),
        })
      )
    ) {
      return;
    }
    perform(() => runtime.enable(id, enable));
  }

  function remove({ manifest: { id, name } }: Entry) {
    if (confirm(t['com.affine.plugins.remove-confirm']({ name }))) {
      perform(() => runtime.removeCatalogPlugin(id));
    }
  }

  return (
    <section className="ext-settings" data-plugins-off>
      <style>{settingsStyle}</style>
      <div className="ext-head">
        <h3>{t['com.affine.plugins.safe.title']()}</h3>
        <button disabled={busy} onClick={restartWithPlugins}>
          {t['com.affine.plugins.safe.restart']()}
        </button>
      </div>
      <p>{t['com.affine.plugins.safe.help']()}</p>
      {issue && <p role="alert">{issue}</p>}
      {errors.map((error, index) => (
        <p role="alert" key={index}>
          {String(error)}
        </p>
      ))}
      {loading && <p role="status">{t['com.affine.plugins.safe.loading']()}</p>}
      {!loading && !entries.length && !errors.length && (
        <p className="ext-empty">{t['com.affine.plugins.safe.empty']()}</p>
      )}
      {entries.map(entry => {
        const { manifest, source, reason } = entry;
        const { id, name, version } = manifest;
        const on = runtime.isOn(entry);
        // The switch keeps its name, because its state says whether it is on.
        const title = `${on ? t.Disable() : t.Enable()} ${name}`;
        return (
          <article key={id} data-plugin={id} data-enabled={on}>
            <div className="ext-summary">
              <span className="ext-info">
                <strong>
                  {name} {!source.unread && <small dir="ltr">{version}</small>}
                </strong>
                <small>{id}</small>
              </span>
              <button
                className="ext-danger"
                disabled={busy}
                aria-label={`${t['com.affine.plugins.remove']()} ${name}`}
                onClick={() => remove(entry)}
              >
                {t['com.affine.plugins.remove']()}
              </button>
              {/* With an update waiting, only a normal start can show it. */}
              {source.installed && (
                <button
                  className="ext-switch"
                  role="switch"
                  aria-label={name}
                  aria-checked={on}
                  title={title}
                  disabled={busy}
                  onClick={() => toggle(entry)}
                >
                  <span />
                </button>
              )}
            </div>
            {source.alternate?.action === 'Roll back' && (
              <button
                className="ext-revision"
                disabled={busy}
                onClick={() => perform(() => runtime.changeRevision(id))}
              >
                {t['com.affine.plugins.rollback-to']({
                  version: source.alternate.manifest.version,
                })}
              </button>
            )}
            {reason && <p role="alert">{reason}</p>}
          </article>
        );
      })}
      {server?.value && (
        <button
          disabled={busy}
          onClick={() =>
            perform(async () => {
              await server.save('');
              restartWithPlugins();
            })
          }
        >
          {t['com.affine.plugins.disconnect']()}
        </button>
      )}
    </section>
  );
}
