import { useI18n } from '@affine/i18n';
import { useEffect, useId, useState } from 'react';

import { changelogText } from './changelog';
import { errorText } from './errors';
import { FeatureRequirements } from './feature-requirements';
import { Glyph } from './glyph';
import type { Host, PlannedChange } from './host';
import { localiseSchema } from './i18n';
import { changes, newPermissions } from './permissions';
import { type Entry, isEnabled } from './plugin';
import { PluginDataButton } from './plugin-data';
import { PluginGrants } from './plugin-grants';
import type { Perform } from './plugin-install';
import { PluginProblems } from './plugin-problems';
import {
  changeLabel,
  publisherFacts,
  publisherLabel,
  reviewChanges,
  reviewPlugins,
  versionName,
} from './review-dialog';
import { classifyChange } from './revisions';
import { RuntimeDiagnosticsPanel } from './runtime-diagnostics-panel';
import { SettingsForm } from './settings-form';
import { CommandShortcuts } from './shortcut-settings';
import { keyFingerprint, publisherStatus } from './signature';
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
  /** Load the app again, and show these settings afterwards. */
  reload: () => Promise<void>;
};

function Diagnostics({ entry }: { entry: Entry }) {
  const t = useI18n();
  const [, refresh] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const { running, queued, stalled, tasks } = entry.tasks.stats();
  const resources = Object.entries(entry.lifetime.resources()).sort(
    ([, a], [, b]) => b - a
  );
  return (
    <details
      className="ext-timings"
      data-plugin-performance=""
      onToggle={event => {
        setExpanded(event.currentTarget.open);
        if (event.currentTarget.open) {
          refresh(value => value + 1);
        }
      }}
    >
      <summary>{t['com.affine.plugins.performance.title']()}</summary>
      {expanded && <RuntimeDiagnosticsPanel lifetime={entry.lifetime} />}
      <p>
        {t['com.affine.plugins.performance.summary']({
          subscriptions: String(entry.lifetime.subscriptions.length),
          running: String(running),
          queued: String(queued),
          stalled: String(stalled),
        })}
      </p>
      {resources.length > 0 && (
        <p>
          {resources.map(([kind, count]) => `${kind} ${count}`).join(' · ')}
        </p>
      )}
      {tasks.map(({ name, state, done, total }, index) => (
        <p key={index}>
          {name}: {t[`com.affine.plugins.performance.${state}`]()}
          {done !== undefined &&
            ` · ${
              total === undefined
                ? done
                : t['com.affine.plugins.performance.done-of']({
                    done: String(done),
                    total: String(total),
                  })
            }`}
        </p>
      ))}
      <table>
        <thead>
          <tr>
            <th>{t['com.affine.plugins.performance.operation']()}</th>
            <th>{t['com.affine.plugins.performance.calls']()}</th>
            <th>{t['com.affine.plugins.performance.errors']()}</th>
            <th>{t['com.affine.plugins.performance.median']()}</th>
            <th>{t['com.affine.plugins.performance.p95']()}</th>
            <th>{t['com.affine.plugins.performance.slowest']()}</th>
            <th>{t['com.affine.plugins.performance.blocked']()}</th>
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
      <button onClick={() => refresh(value => value + 1)}>
        {t['com.affine.plugins.performance.refresh']()}
      </button>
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
            .then(() => notify(t['com.affine.plugins.performance.copied']()))
            .catch(error => notify(errorText(error)));
        }}
      >
        {t['com.affine.plugins.performance.copy']()}
      </button>
    </details>
  );
}

/** What the publisher says about themselves, and the key that signed. */
function PublisherDetails({
  entry,
  knownKey,
}: {
  entry: Entry;
  knownKey?: string;
}) {
  const t = useI18n();
  const { publisher } = entry.source;
  const [print, setPrint] = useState('');
  useEffect(() => {
    let current = true;
    setPrint('');
    if (publisher) {
      keyFingerprint(publisher.key)
        .then(value => current && setPrint(value))
        .catch(console.warn);
    }
    return () => {
      current = false;
    };
  }, [publisher]);
  const facts = publisherFacts(entry.manifest);
  const status = publisherStatus(knownKey, publisher);
  return (
    <>
      {facts.length > 0 && (
        <div className="ext-diff">
          <b>{t['com.affine.plugins.review.publisher']()}</b>
          {facts.map(([label, value, url]) => (
            <p dir="auto" key={label}>
              {label}:{' '}
              {url ? (
                <a href={url} target="_blank" rel="noreferrer noopener">
                  {value}
                </a>
              ) : (
                value
              )}
            </p>
          ))}
        </div>
      )}
      <p>
        {publisherLabel(status)}
        {publisher && print && (
          <>
            {' '}
            {t['com.affine.plugins.publisher.key']()}{' '}
            <code dir="ltr">{print}</code>
          </>
        )}
      </p>
    </>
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
  reload,
}: PluginRowProps) {
  const t = useI18n();
  const issueId = useId();
  const { manifest, status, source, reason } = entry;
  const name = (id: string) => runtime.entries.get(id)?.manifest.name ?? id;
  const enabled = isEnabled(status);
  const policy = runtime.binding.policy;
  const policyDecision = policy?.mode === 'ready' && policy.decision(manifest);
  const suspended = runtime.policySuspended(entry);
  // One that failed or waits for a reload stays approved and keeps its IDs.
  const approved = !enabled && source.installed && source.enabled;
  const issue = enabled ? undefined : blocked;
  // Enabling the other plugin first also starts this one again.
  const note = status === 'blocked' ? reason : issue;
  const enabling = source.installed
    ? { id: manifest.id, update: false, enable: true }
    : manifest.id;
  // The review offers to change what this plugin needs as well.
  const stuck = !!issue && !runtime.canChange(enabling);
  const statusKey = status === 'pending reload' ? 'pending' : status;
  // Both name the plugin. The switch keeps its name, because its state says
  // whether it is on.
  const toggleLabel = `${enabled ? t.Disable() : t.Enable()} ${manifest.name}`;
  const dependencies = Object.keys(manifest.dependencies);
  const optional = Object.keys(manifest.optionalDependencies ?? {});
  const difference = changes(source.previousManifest, manifest);
  const { alternate } = source;
  const update = alternate?.action === 'Update' ? alternate : undefined;
  const alternateName = alternate
    ? versionName(
        alternate.manifest.version,
        manifest.version,
        // What the server has now is told by what it is, not by a date.
        update ? undefined : alternate.approvedAt
      )
    : '';
  // A release that the remembered publisher key does not allow.
  const untrusted = source.publisherIssue ?? alternate?.publisherIssue;
  const untrustedText =
    untrusted && t[`com.affine.plugins.publisher.${untrusted}`]();
  const published = runtime.published.get(manifest.id);
  // It is approved, but nothing runs until the user decides about an update.
  const paused = runtime.isPaused(entry);
  // No advice to update to a version that does not run here.
  const pausedText =
    paused && (source.why === 'revoked' || source.keep || !stuck);
  const kind =
    source.updateFrom && classifyChange(source.updateFrom, manifest.version);
  const changelog = changelogText(manifest, source.updateFrom);
  const addedPermissions = newPermissions(source.previousManifest, manifest);
  const stopping = runtime.dependents(manifest.id);
  const dependents = stopping.map(entry => entry.manifest.name);
  const installLabel = source.recorded
    ? t['com.affine.plugins.update.update']()
    : source.removed
      ? t['com.affine.plugins.reinstall']()
      : t['com.affine.plugins.install']();
  // Stopping a plugin closes its editors. Its dependents stop as well.
  const mayStop = () =>
    runtime.unsavedWork.confirmDiscard(
      [entry, ...stopping].map(({ manifest }) => manifest.id)
    );

  /** Approve this plugin, with everything that has to change with it. */
  function approve(change: string | PlannedChange, confirmLabel: string) {
    const id = manifest.id;
    const version = (update && change === id ? update : { manifest }).manifest
      .version;
    perform(async () => {
      const changes = await reviewChanges(
        runtime,
        runtime.proposeChanges([change]),
        t['com.affine.plugins.trust-install']({
          name: manifest.name,
          version,
          id,
        }),
        confirmLabel
      );
      if (changes.length) {
        await runtime.applyChanges(changes);
        if (runtime.reloadNeeded) {
          await reload();
        }
      }
    });
  }

  function changeEnabled(enable: boolean) {
    if (enable) {
      approve(enabling, source.installed ? t.Enable() : installLabel);
      return;
    }
    if (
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
    if (!mayStop()) {
      return;
    }
    perform(async () => {
      await runtime.enable(manifest.id, false);
      if (runtime.reloadNeeded) {
        await reload();
      }
    });
  }

  function trustPublisher() {
    const message = t['com.affine.plugins.publisher.trust-confirm']({
      name: manifest.name,
    });
    if (!confirm(message)) {
      return;
    }
    perform(async () => {
      await runtime.trustPublisher(manifest.id);
      await reload();
    });
  }

  function keep() {
    perform(async () => {
      await runtime.keepVersion(manifest.id);
      if (runtime.reloadNeeded) {
        await reload();
      }
    });
  }

  function rollBack() {
    if (!alternate) {
      return;
    }
    const { name, version, id } = alternate.manifest;
    perform(async () => {
      const approved = await reviewPlugins({
        title: t['com.affine.plugins.trust-install']({
          name,
          version: alternateName,
          id,
        }),
        confirmLabel: t['com.affine.plugins.update.roll-back'](),
        note: t['com.affine.plugins.update.older-data'](),
        items: [
          {
            id,
            because: 'chosen',
            manifest: alternate.manifest,
            approval: alternate.approval,
            base: source.base,
            previous: manifest,
            change: classifyChange(manifest.version, version),
            off: !source.enabled,
            resets: runtime.grants.isResetBy(
              alternate.manifest,
              alternate.approval
            ),
          },
        ],
        check: () => ({
          issues: runtime.revisionIssues(id, alternate.manifest),
          warnings: [],
        }),
      });
      if (approved?.length) {
        await runtime.changeRevision(id);
        await reload();
      }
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
                {source.updateFrom &&
                  source.updateFrom !== manifest.version &&
                  `${source.updateFrom} → `}
                {manifest.version}
              </small>
              {source.development && (
                <>
                  {' '}
                  <small className="ext-development">
                    {t['com.affine.plugins.developer.badge']()}
                  </small>
                </>
              )}
            </strong>
            <small dir="auto">
              {manifest.description ??
                manifest.contributes.commands[0]?.title ??
                manifest.id}
            </small>
          </span>
        </button>
        {/* For the pointer. The button before it does the same for others. */}
        <button
          className="ext-more"
          aria-hidden
          tabIndex={-1}
          title={t['com.affine.plugins.details-toggle']({
            name: manifest.name,
          })}
          onClick={toggle}
        >
          <Glyph path="m9 6 6 6-6 6" />
        </button>
        {status === 'pending reload' ? (
          suspended && policyDecision === 'restrict' ? null : (
            <button onClick={() => perform(reload)}>
              {t['com.affine.plugins.reload']()}
            </button>
          )
        ) : !source.installed ? (
          <button
            className={source.recorded ? 'ext-update' : undefined}
            disabled={busy || stuck}
            aria-label={`${installLabel} ${manifest.name}`}
            aria-describedby={issue ? issueId : undefined}
            onClick={() => changeEnabled(true)}
          >
            {installLabel}
          </button>
        ) : (
          <button
            className="ext-switch"
            role="switch"
            aria-label={manifest.name}
            aria-checked={enabled}
            title={toggleLabel}
            disabled={busy || stuck}
            aria-describedby={issue ? issueId : undefined}
            onClick={() => changeEnabled(!enabled)}
          >
            <span />
          </button>
        )}
      </div>
      {policyDecision === 'recommend' && (
        <p data-workspace-recommendation="">
          {t['com.affine.plugins.workspace-extensions.recommended']()}
        </p>
      )}
      {suspended && policyDecision === 'restrict' && !note && (
        <p>{t['com.affine.plugins.workspace-extensions.blocked']()}</p>
      )}
      {suspended && policy?.allowsView && policyDecision !== 'restrict' && (
        <p>{t['com.affine.plugins.workspace-extensions.pending']()}</p>
      )}
      {pausedText && kind && (
        <p className="ext-note">
          {changeLabel(kind)}{' '}
          {source.why === 'revoked'
            ? t['com.affine.plugins.update.revoked-before']({
                version: source.updateFrom ?? '',
              })
            : t[
                `com.affine.plugins.update.${source.keep ? 'paused' : 'earlier'}`
              ]({ version: source.updateFrom ?? '' })}
        </p>
      )}
      {addedPermissions.length > 0 && (
        <p className="ext-note">
          {t['com.affine.plugins.review.new-permissions']()}{' '}
          {addedPermissions.join(' · ')}
        </p>
      )}
      {source.why === 'held' && (
        <p className="ext-note">
          {t['com.affine.plugins.update.held']({ version: manifest.version })}
        </p>
      )}
      {update?.issue && (
        <p className="ext-note">
          {t['com.affine.plugins.update.incompatible']({
            version: update.manifest.version,
            reason: update.issue,
          })}
          <FeatureRequirements
            runtime={runtime}
            manifest={update.manifest}
            alternate
          />
        </p>
      )}
      {untrustedText && (
        <div className="ext-note">
          {untrustedText !== note && <p role="alert">{untrustedText}</p>}
          {untrusted !== 'unchecked' && (
            <button disabled={busy} onClick={trustPublisher}>
              {t['com.affine.plugins.publisher.trust']()}
            </button>
          )}
        </div>
      )}
      {published && (
        <p className="ext-note">
          {t['com.affine.plugins.update.published']({
            version: published.version ?? '',
          })}
        </p>
      )}
      {runtime.unlisted.has(manifest.id) && (
        <p className="ext-note">{t['com.affine.plugins.update.unlisted']()}</p>
      )}
      {alternate && !alternate.issue && (
        <button
          className="ext-revision"
          disabled={busy}
          onClick={() =>
            update
              ? approve(manifest.id, t['com.affine.plugins.update.update']())
              : rollBack()
          }
        >
          {update
            ? t['com.affine.plugins.update.to']({ version: alternateName })
            : t['com.affine.plugins.update.roll-back-to']({
                version: alternateName,
              })}
        </button>
      )}
      {source.keep && status !== 'pending reload' && (
        <button className="ext-revision" disabled={busy} onClick={keep}>
          {t['com.affine.plugins.update.keep']({
            version: versionName(
              source.keep.version,
              manifest.version,
              source.keep.approvedAt
            ),
          })}
        </button>
      )}
      {(approved || paused) && (
        <button
          className="ext-revision"
          aria-label={`${t['com.affine.plugins.leave-off']()}: ${manifest.name}`}
          disabled={busy}
          onClick={() => changeEnabled(false)}
        >
          {t['com.affine.plugins.leave-off']()}
        </button>
      )}
      {manifest.tier === 'isolated' && (
        <p className="ext-note" data-isolated-execution="">
          {t['com.affine.plugins.isolated.description']()}
        </p>
      )}
      <FeatureRequirements runtime={runtime} manifest={manifest} open={open} />
      {issue ? (
        <p className="ext-note" id={issueId}>
          {note}
        </p>
      ) : (
        reason && <p role="alert">{reason}</p>
      )}
      {open && (
        <div className="ext-details">
          <PluginGrants runtime={runtime} entry={entry} editable={enabled} />
          {changelog && (
            <div className="ext-diff">
              <b>{t['com.affine.plugins.review.publisher']()}</b>
              <p dir="auto">{changelog}</p>
            </div>
          )}
          {difference.length > 0 && (
            <div className="ext-diff">
              <b>{t['com.affine.plugins.review.requirements']()}</b>
              {difference.map(item => (
                <p dir="ltr" key={item}>
                  {item}
                </p>
              ))}
            </div>
          )}
          <details className="ext-facts">
            <summary>{t['com.affine.plugins.technical-details']()}</summary>
            <p>
              <b>{t['com.affine.plugins.server']()}</b> · {manifest.tier}
              {source.installed &&
                ` · ${t[`com.affine.plugins.status.${statusKey}`]()}`}
            </p>
            <code>{manifest.id}</code>
            <p>
              {t['com.affine.plugins.sdk-version']({
                version: manifest.sdkVersion,
              })}{' '}
              · {manifest.platforms.join(', ')}
            </p>
            <p>{source.base}</p>
            <PublisherDetails
              entry={entry}
              knownKey={runtime.publisherKey(manifest.id)}
            />
          </details>
          {!!dependencies.length && (
            <p>
              <b>{t['com.affine.plugins.requires']()}</b>{' '}
              {dependencies.map(name).join(', ')}
            </p>
          )}
          {optional.length > 0 && (
            <p>
              {t['com.affine.plugins.optional']({
                names: optional.map(name).join(', '),
              })}
            </p>
          )}
          {source.installed && <PluginProblems entry={entry} />}
          {source.installed && <Diagnostics entry={entry} />}
          {!!dependents.length && (
            <p>
              <b>{t['com.affine.plugins.used-by']()}</b> {dependents.join(', ')}
            </p>
          )}
          <CommandShortcuts
            runtime={runtime}
            entry={entry}
            editable={enabled}
          />
          {!enabled && status !== 'pending reload' && (
            <PluginDataButton
              runtime={runtime}
              id={manifest.id}
              name={manifest.name}
            />
          )}
          {/* Leaving developer mode takes a developer build away. */}
          {(source.installed || source.recorded) && !source.development && (
            <button className="ext-danger" disabled={busy} onClick={remove}>
              {t['com.affine.plugins.remove']()}
            </button>
          )}
          {enabled && source.schema && entry.validate && (
            <SettingsForm
              runtime={runtime}
              key={`${manifest.id}:${runtime.binding.workspaceRevision}`}
              id={manifest.id}
              schema={localiseSchema(source.schema, source.translations)}
            />
          )}
          {enabled && <PluginSlot id="settings" owner={manifest.id} />}
        </div>
      )}
    </article>
  );
}
