import { useI18n } from '@affine/i18n';
import { useId } from 'react';

import { Glyph } from './glyph';
import type { Host } from './host';
import { type Entry, isEnabled } from './plugin';
import type { Perform } from './plugin-install';
import { SettingsForm } from './settings-form';
import { PluginSlot } from './slots';

type PluginRowProps = {
  entry: Entry;
  blocked?: string;
  runtime: Host;
  busy: boolean;
  open: boolean;
  toggle: () => void;
  perform: Perform;
};

export function PluginRow({
  entry,
  blocked,
  runtime,
  busy,
  open,
  toggle,
  perform,
}: PluginRowProps) {
  const t = useI18n();
  const issueId = useId();
  const { manifest, status, source, reason } = entry;
  const entries = [...runtime.entries.values()];
  const name = (id: string) => runtime.entries.get(id)?.manifest.name ?? id;
  const enabled = isEnabled(status);
  const issue = enabled ? undefined : blocked;
  const statusKey = status === 'pending reload' ? 'pending' : status;
  const toggleLabel = enabled ? t.Disable() : t.Enable();
  const dependencies = Object.keys(manifest.dependencies);
  const dependents = runtime
    .dependents(manifest.id)
    .map(entry => entry.manifest.name);

  function changeEnabled() {
    if (!enabled) {
      const { name, version, id, tier, capabilities } = manifest;
      const message = [
        source.base,
        t['com.affine.plugins.trust-install']({ name, version, id }),
        [tier, ...capabilities].join(' · '),
        ...(manifest.changelog ? [manifest.changelog] : []),
        t['com.affine.plugins.trust'](),
        source.approval,
      ].join('\n');
      if (!confirm(message)) {
        return;
      }
    }
    if (
      enabled &&
      dependents.length &&
      !confirm(
        t['com.affine.plugins.disable-dependents']({
          name: manifest.name,
          dependents: dependents.join(', '),
        })
      )
    ) {
      return;
    }
    perform(async () => {
      await runtime.enable(manifest.id, !enabled);
      if (
        source.updateFrom ||
        entries.some(entry => entry.status === 'pending reload')
      ) {
        location.reload();
      }
    });
  }

  function changeRevision() {
    const next = source.alternate;
    if (!next) {
      return;
    }
    const { name, version, id, tier, capabilities, changelog } = next.manifest;
    if (
      !confirm(
        [
          `${next.action} · ${manifest.version} → ${version}`,
          source.base,
          t['com.affine.plugins.trust-install']({ name, version, id }),
          [tier, ...capabilities].join(' · '),
          changelog,
          t['com.affine.plugins.trust'](),
          'Only the plugin code changes. Older versions may not read newer data.',
          next.approval,
        ]
          .filter(Boolean)
          .join('\n')
      )
    ) {
      return;
    }
    perform(async () => {
      await runtime.changeRevision(id);
      location.reload();
    });
  }

  function remove() {
    let message = t['com.affine.plugins.remove-confirm']({
      name: manifest.name,
    });
    if (dependents.length) {
      message +=
        ' ' +
        t['com.affine.plugins.remove-dependents']({
          dependents: dependents.join(', '),
        });
    }
    if (!confirm(message)) {
      return;
    }
    perform(async () => {
      await runtime.removeCatalogPlugin(manifest.id);
      location.reload();
    });
  }

  return (
    <article
      data-plugin={manifest.id}
      data-enabled={enabled}
      data-installed={source.installed}
    >
      <div className="ext-summary">
        <button
          onClick={toggle}
          aria-expanded={open}
          aria-label={t['com.affine.plugins.details']({ name: manifest.name })}
        >
          <span className="ext-symbol">
            <Glyph path={manifest.icon} />
          </span>
          <span className="ext-info">
            <strong>
              {manifest.name} <small>{manifest.version}</small>
            </strong>
            <small>
              {manifest.description ??
                manifest.contributes.commands[0]?.title ??
                manifest.id}
            </small>
          </span>
        </button>
        <button
          className="ext-more"
          aria-label={t['com.affine.plugins.details-toggle']({
            name: manifest.name,
          })}
          aria-expanded={open}
          onClick={toggle}
        >
          <Glyph path="m9 6 6 6-6 6" />
        </button>
        {status === 'pending reload' ? (
          <button onClick={() => location.reload()}>
            {t['com.affine.plugins.reload']()}
          </button>
        ) : !source.installed ? (
          <button
            disabled={busy || !!issue}
            aria-describedby={issue ? issueId : undefined}
            onClick={changeEnabled}
          >
            {source.updateFrom
              ? 'Update'
              : source.removed
                ? t['com.affine.plugins.reinstall']()
                : t['com.affine.plugins.install']()}
          </button>
        ) : (
          <button
            className="ext-switch"
            aria-label={toggleLabel}
            aria-pressed={enabled}
            title={`${toggleLabel} ${manifest.name}`}
            disabled={busy || !!issue}
            aria-describedby={issue ? issueId : undefined}
            onClick={changeEnabled}
          >
            <span />
          </button>
        )}
      </div>
      {source.updateFrom && (
        <p>
          Update available · {source.updateFrom} → {manifest.version}. Approval
          required.
        </p>
      )}
      {source.alternate && (
        <button disabled={busy} onClick={changeRevision}>
          {source.alternate.action} to {source.alternate.manifest.version}
        </button>
      )}
      {issue ? (
        <p id={issueId}>{issue}</p>
      ) : (
        reason && <p role="alert">{reason}</p>
      )}
      {open && (
        <div className="ext-details">
          <p>
            <b>{t['com.affine.plugins.server']()}</b> · {manifest.tier}
            {source.installed &&
              ` · ${t[`com.affine.plugins.status.${statusKey}`]()}`}
          </p>
          <code>{manifest.id}</code>
          {manifest.changelog && <p>{manifest.changelog}</p>}
          <p>{source.base}</p>
          {manifest.node && <p>{t['com.affine.plugins.node-off']()}</p>}
          <p>
            <b>{t['com.affine.plugins.permissions']()}</b>{' '}
            {manifest.capabilities.join(', ') ||
              t['com.affine.plugins.none-requested']()}
          </p>
          {!!dependencies.length && (
            <p>
              <b>{t['com.affine.plugins.requires']()}</b>{' '}
              {dependencies.map(name).join(', ')}
            </p>
          )}
          {!!dependents.length && (
            <p>
              <b>{t['com.affine.plugins.used-by']()}</b> {dependents.join(', ')}
            </p>
          )}
          {manifest.contributes.commands.map(command => (
            <div key={command.id} className="ext-command">
              <span>{command.editor?.title ?? command.title}</span>
              <kbd>
                {command.keybinding
                  ?.replace('$mod', 'Ctrl/⌘')
                  .replace(/Key([A-Z])/, '$1') ??
                  (command.editor?.surfaces.includes('slash')
                    ? `/${command.editor.aliases?.[0] ?? command.id.split('.').at(-1)}`
                    : '')}
              </kbd>
            </div>
          ))}
          {source.installed && (
            <button className="ext-danger" disabled={busy} onClick={remove}>
              {t['com.affine.plugins.remove']()}
            </button>
          )}
          {enabled && source.schema && entry.validate && (
            <SettingsForm
              runtime={runtime}
              key={`${manifest.id}:${runtime.binding.workspaceRevision}`}
              id={manifest.id}
              schema={source.schema}
            />
          )}
          {enabled && <PluginSlot id="settings" owner={manifest.id} />}
        </div>
      )}
    </article>
  );
}
