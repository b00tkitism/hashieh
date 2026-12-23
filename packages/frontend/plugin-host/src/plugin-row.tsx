import { useI18n } from '@affine/i18n';
import { useId, useState } from 'react';

import { changelogText } from './changelog';
import { Glyph } from './glyph';
import type { Host } from './host';
import { shortcutLabel } from './keybindings';
import {
  changes,
  permissionDescriptions,
  readAccess,
  requestedAccess,
} from './permissions';
import { type Entry, isEnabled } from './plugin';
import { PluginGrants } from './plugin-grants';
import type { Perform } from './plugin-install';
import { PluginProblems } from './plugin-problems';
import { SettingsForm } from './settings-form';
import { PluginSlot } from './slots';
import { notify } from './ui';

type PluginRowProps = {
  entry: Entry;
  blocked?: string;
  runtime: Host;
  busy: boolean;
  open: boolean;
  toggle: () => void;
  perform: Perform;
};

function Diagnostics({ entry }: { entry: Entry }) {
  const [, refresh] = useState(0);
  const { running, queued, stalled, tasks } = entry.tasks.stats();
  const resources = Object.entries(entry.lifetime.resources()).sort(
    ([, a], [, b]) => b - a
  );
  return (
    <details
      className="ext-timings"
      onToggle={event => {
        if (event.currentTarget.open) {
          refresh(value => value + 1);
        }
      }}
    >
      <summary>Performance</summary>
      <p>
        {entry.lifetime.subscriptions.length} subscriptions · {running} running
        · {queued} queued · {stalled} not stopping
      </p>
      {resources.length > 0 && (
        <p>
          {resources.map(([kind, count]) => `${kind} ${count}`).join(' · ')}
        </p>
      )}
      {tasks.map(({ name, state, done, total }, index) => (
        <p key={index}>
          {name}: {state === 'stalled' ? 'cancelled, not stopping' : state}
          {done !== undefined &&
            ` · ${done}${total === undefined ? '' : ` of ${total}`}`}
        </p>
      ))}
      <table>
        <thead>
          <tr>
            <th>Operation</th>
            <th>Calls</th>
            <th>Errors</th>
            <th>Median</th>
            <th>p95</th>
            <th>Slowest</th>
            <th>Blocked</th>
          </tr>
        </thead>
        <tbody>
          {entry.timings.snapshot().map(item => (
            <tr key={item.name}>
              <th scope="row">{item.name}</th>
              <td>{item.count}</td>
              <td>{item.errors}</td>
              <td>{item.medianMs.toFixed(1)} ms</td>
              <td>{item.p95Ms.toFixed(1)} ms</td>
              <td>{item.maxMs.toFixed(1)} ms</td>
              <td>{item.maxBlockedMs.toFixed(1)} ms</td>
            </tr>
          ))}
        </tbody>
      </table>
      <button onClick={() => refresh(value => value + 1)}>Refresh</button>
      <button
        onClick={() => {
          const report = {
            plugin: entry.manifest.id,
            version: entry.manifest.version,
            ...entry.tasks.stats(),
            resources: entry.lifetime.resources(),
            timings: entry.timings.snapshot(),
          };
          navigator.clipboard
            .writeText(JSON.stringify(report, null, 2))
            .then(() => notify('Report copied'))
            .catch(error => notify(String(error)));
        }}
      >
        Copy report
      </button>
    </details>
  );
}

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
  // One that failed or waits for a reload stays approved and keeps its IDs.
  const approved = !enabled && source.installed && source.enabled;
  const issue = enabled ? undefined : blocked;
  // Enabling the other plugin first also starts this one again.
  const note = status === 'blocked' ? reason : issue;
  const statusKey = status === 'pending reload' ? 'pending' : status;
  const toggleLabel = enabled ? t.Disable() : t.Enable();
  const dependencies = Object.keys(manifest.dependencies);
  const optional = Object.keys(manifest.optionalDependencies ?? {});
  const difference = changes(source.previousManifest, manifest);
  const changelog = changelogText(manifest, source.updateFrom);
  const { previousManifest } = source;
  const before = previousManifest && requestedAccess(previousManifest);
  const addedPermissions = requestedAccess(manifest).filter(
    permission => before && !before.includes(permission)
  );
  const stopping = runtime.dependents(manifest.id);
  const dependents = stopping.map(entry => entry.manifest.name);
  const reload = async () => {
    await runtime.unsavedWork.reload();
  };
  // Stopping a plugin closes its editors. Its dependents stop as well.
  const mayStop = () =>
    runtime.unsavedWork.confirmDiscard(
      [entry, ...stopping].map(({ manifest }) => manifest.id)
    );

  function changeEnabled(enable: boolean) {
    if (enable) {
      const { name, version, id, tier } = manifest;
      const message = [
        source.base,
        t['com.affine.plugins.trust-install']({ name, version, id }),
        [tier, readAccess, ...permissionDescriptions(manifest)].join(' · '),
        ...difference,
        ...(changelog ? [changelog] : []),
        t['com.affine.plugins.trust'](),
        source.approval,
      ].join('\n');
      if (!confirm(message)) {
        return;
      }
    }
    if (
      !enable &&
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
    if (!enable && !mayStop()) {
      return;
    }
    perform(async () => {
      await runtime.enable(manifest.id, enable);
      if (enable && !source.installed) {
        throw new Error(entry.reason ?? 'Installation failed');
      }
      if (
        source.updateFrom ||
        entries.some(entry => entry.status === 'pending reload')
      ) {
        await reload();
      }
    });
  }

  function changeRevision() {
    const next = source.alternate;
    if (!next) {
      return;
    }
    const { name, version, id, tier } = next.manifest;
    if (
      !confirm(
        [
          `${next.action} · ${manifest.version} → ${version}`,
          source.base,
          t['com.affine.plugins.trust-install']({ name, version, id }),
          [tier, readAccess, ...permissionDescriptions(next.manifest)].join(
            ' · '
          ),
          ...changes(manifest, next.manifest),
          changelogText(next.manifest, manifest.version),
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
      await reload();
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
    if (!confirm(message) || !mayStop()) {
      return;
    }
    perform(async () => {
      await runtime.removeCatalogPlugin(manifest.id);
      await reload();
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
              {manifest.name}{' '}
              <small dir="ltr">
                {source.updateFrom && `${source.updateFrom} → `}
                {manifest.version}
              </small>
            </strong>
            <small>
              {(source.updateFrom && changelog) ||
                (manifest.description ??
                  manifest.contributes.commands[0]?.title ??
                  manifest.id)}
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
          <button onClick={() => perform(reload)}>
            {t['com.affine.plugins.reload']()}
          </button>
        ) : !source.installed ? (
          <button
            className={source.updateFrom ? 'ext-update' : undefined}
            disabled={busy || !!issue}
            aria-describedby={issue ? issueId : undefined}
            onClick={() => changeEnabled(true)}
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
            onClick={() => changeEnabled(!enabled)}
          >
            <span />
          </button>
        )}
      </div>
      {addedPermissions.length > 0 && (
        <p className="ext-note">
          New permissions: {addedPermissions.join(', ')}
        </p>
      )}
      {source.alternate && (
        <button
          className="ext-revision"
          disabled={busy}
          onClick={changeRevision}
        >
          {source.alternate.action} to {source.alternate.manifest.version}
        </button>
      )}
      {approved && (
        <button
          className="ext-revision"
          disabled={busy}
          onClick={() => changeEnabled(false)}
        >
          {t.Disable()}
        </button>
      )}
      {issue ? (
        <p className="ext-note" id={issueId}>
          {note}
        </p>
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
          <p>
            SDK {manifest.sdkVersion} · {manifest.platforms.join(', ')}
          </p>
          {changelog && !source.updateFrom && <p>{changelog}</p>}
          {difference.length > 0 && (
            <div className="ext-diff">
              <b>Changes to requirements</b>
              {difference.map(item => (
                <p dir="ltr" key={item}>
                  {item}
                </p>
              ))}
            </div>
          )}
          <p>{source.base}</p>
          <p>
            <b>{t['com.affine.plugins.permissions']()}</b>{' '}
            {permissionDescriptions(manifest).join(' · ') ||
              t['com.affine.plugins.none-requested']()}
          </p>
          <p>{readAccess}</p>
          {enabled && <PluginGrants runtime={runtime} entry={entry} />}
          {!!dependencies.length && (
            <p>
              <b>{t['com.affine.plugins.requires']()}</b>{' '}
              {dependencies.map(name).join(', ')}
            </p>
          )}
          {optional.length > 0 && (
            <p>Optional: {optional.map(name).join(', ')}</p>
          )}
          {source.installed && <PluginProblems entry={entry} />}
          {source.installed && <Diagnostics entry={entry} />}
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
                  ? shortcutLabel(command.keybinding)
                  : command.editor?.surfaces.includes('slash')
                    ? `/${command.editor.aliases?.[0] ?? command.id.split('.').at(-1)}`
                    : ''}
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
