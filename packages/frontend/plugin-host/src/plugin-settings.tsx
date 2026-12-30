import { useI18n } from '@affine/i18n';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { isDeployment } from './deployment-mode';
import { errorText } from './errors';
import { giveFocusBack } from './give-focus';
import { Glyph } from './glyph';
import type { Host } from './host';
import { localiseSchema } from './i18n';
import { type Entry, hasUpdate, isEnabled } from './plugin';
import { UnlistedPluginData } from './plugin-data';
import { DeveloperMode, TrustedServer } from './plugin-install';
import { PluginRow } from './plugin-row';
import { reviewChanges } from './review-dialog';
import { host, safeModeHost, usePluginRevision } from './runtime';
import { SafeModeSettings } from './safe-mode';
import { ServerStore } from './server-store';
import { SettingsForm } from './settings-form';
import {
  type RegisteredSection,
  settingsSections,
} from './settings-navigation';
import { lastSettingsView, reloadSettings } from './settings-return';
import { settingsStyle } from './settings-style';
import { PluginSlot } from './slots';
import { countUpdates } from './update-notices';
import { WorkspaceExtensionSettings } from './workspace-extension-settings';

function matchesStatus(entry: Entry, filter: string, blocked: boolean) {
  switch (filter) {
    case 'updates':
      return hasUpdate(entry.source);
    case 'issues':
      return blocked || !!entry.reason || entry.status === 'failed';
    case 'enabled':
      return isEnabled(entry.status);
    case 'disabled':
      return entry.source.installed && !isEnabled(entry.status);
    default:
      return true;
  }
}

/** What had the focus, and in the row of which plugin. */
type Focused = { element: HTMLElement; plugin?: string };

function noteFocus(): Focused | undefined {
  const element = document.activeElement;
  return element instanceof HTMLElement
    ? {
        element,
        plugin: element.closest<HTMLElement>('[data-plugin]')?.dataset.plugin,
      }
    : undefined;
}

/** Give it back if it was lost, but not if the user has moved on. */
function returnFocus(
  { element, plugin }: Focused,
  section: HTMLElement | null
) {
  const { activeElement } = document;
  if (activeElement && !activeElement.contains(section)) {
    return;
  }
  // The button can be gone, or the row in another list.
  const next = element.isConnected
    ? element
    : plugin &&
      section?.querySelector<HTMLElement>(
        `[data-plugin="${CSS.escape(plugin)}"] .ext-switch`
      );
  if (next) {
    giveFocusBack(next, { preventScroll: true });
  }
}

/** How many plugins have a version that waits for the user. */
export function usePluginUpdateCount() {
  usePluginRevision();
  return host ? countUpdates(host) : 0;
}

export function usePluginSettingsTabs() {
  const version = usePluginRevision();
  return useMemo(() => {
    if (!host || version === 0) {
      return [];
    }
    const runtime = host;
    const sections = settingsSections(runtime).map(item => ({
      key: item.key,
      title: sectionLabel(runtime, item),
      testId: `plugin-section-${item.owner}-${item.id}`,
    }));
    if (isDeployment()) return sections;
    const standard = [...runtime.entries.values()]
      .filter(
        entry =>
          isEnabled(entry.status) &&
          (entry.manifest.contributes.settings ||
            entry.manifest.contributes.slots.some(s => s.slot === 'settings'))
      )
      .map(({ manifest }) => ({
        key: `plugin:${manifest.id}` as const,
        title: manifest.name,
        testId: `plugin-settings-${manifest.id}`,
      }));
    return [...standard, ...sections];
  }, [version]);
}

function sectionLabel(runtime: Host, item: RegisteredSection) {
  if (isDeployment()) return item.title;
  return runtime.entries.get(item.owner)?.manifest.name + ' · ' + item.title;
}

/** The host keeps control of the fields, their validation and the save.
 * No extension render function executes within the app's settings. */
function Section({
  runtime,
  item,
}: {
  runtime: Host;
  item: RegisteredSection;
}) {
  const entry = runtime.entries.get(item.owner);
  if (!entry?.source.schema || !item.valid()) return null;
  const schema = localiseSchema(entry.source.schema, entry.source.translations);
  const fields = schema.properties as Record<string, unknown>;
  const subset = {
    ...schema,
    properties: Object.fromEntries(item.keys.map(key => [key, fields[key]])),
  };
  return (
    <section className="ext-settings" data-settings-section={item.key}>
      <style>{settingsStyle}</style>
      <h3>
        <bdi>{sectionLabel(runtime, item)}</bdi>
      </h3>
      {item.description && (
        <p>
          <bdi>{item.description}</bdi>
        </p>
      )}
      <SettingsForm
        runtime={runtime}
        schema={subset}
        id={item.owner}
        section={item}
      />
    </section>
  );
}

/** Additional sections remain discoverable from the mobile settings list. */
export function MobilePluginSections() {
  usePluginRevision();
  const runtime = host;
  if (!runtime) return null;
  return (
    <>
      {settingsSections(runtime).map(item => (
        <details key={item.instance} className="ext-settings">
          <summary
            style={{ cursor: 'pointer', paddingBlock: 12, minBlockSize: 44 }}
          >
            <bdi>{sectionLabel(runtime, item)}</bdi>
          </summary>
          <Section runtime={runtime} item={item} />
        </details>
      ))}
    </>
  );
}

export function PluginSettings({ pluginId }: { pluginId?: string } = {}) {
  if (pluginId?.startsWith('section:') && (host || isDeployment()))
    return <NamedSection pluginId={pluginId} />;
  // Deployment settings must never mount management hooks, even when opened
  // from a stale URL, a saved modal state or a safe-mode session.
  return isDeployment() ? null : <PluginManager pluginId={pluginId} />;
}

function NamedSection({ pluginId }: { pluginId: string }) {
  const t = useI18n();
  usePluginRevision();
  const runtime = host;
  const item =
    runtime &&
    settingsSections(runtime).find(item => item.key === 'plugin:' + pluginId);
  if (item && runtime)
    return <Section key={item.instance} runtime={runtime} item={item} />;
  return isDeployment() ? null : <p>{t['com.affine.plugins.unavailable']()}</p>;
}

function PluginManager({ pluginId }: { pluginId?: string }) {
  const t = useI18n();
  const revision = usePluginRevision();
  const [filter, setFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [last] = useState(lastSettingsView);
  const [expanded, setExpanded] = useState(last.expanded);
  const [installing, setInstalling] = useState(!!last.installing);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState('');
  const [checked, setChecked] = useState('');
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** What had the focus when the user started something. */
  const focused = useRef<Focused>(undefined);
  const runtime = host;
  // Below it says the same as the notices.
  useEffect(() => runtime?.showList(), [runtime]);
  // A button that is disabled meanwhile loses the focus.
  useLayoutEffect(() => {
    const last = focused.current;
    if (!busy && last) {
      focused.current = undefined;
      returnFocus(last, section.current);
    }
  }, [busy]);
  // The button that had the app loaded again is gone, and the focus with it.
  useEffect(() => {
    if (!('installing' in last)) {
      return;
    }
    const focus = () => {
      if (!section.current?.contains(document.activeElement)) {
        heading.current?.focus({ preventScroll: true });
      }
    };
    focus();
    // The note behind takes it when it has loaded, unless the user moves on.
    const controller = new AbortController();
    const { signal } = controller;
    const stop = () => controller.abort();
    document.addEventListener('focusin', focus, { signal });
    document.addEventListener('pointerdown', stop, { signal, capture: true });
    document.addEventListener('keydown', stop, { signal, capture: true });
    return stop;
  }, [last]);
  const issues = useMemo(
    () =>
      runtime && revision ? runtime.enableIssues() : new Map<string, string>(),
    [runtime, revision]
  );
  if (!runtime) {
    return safeModeHost ? (
      <SafeModeSettings runtime={safeModeHost} />
    ) : (
      <p>{t['com.affine.plugins.off']()}</p>
    );
  }
  if (pluginId) {
    const entry = runtime.entries.get(pluginId);
    if (!entry || !isEnabled(entry.status)) {
      return <p>{t['com.affine.plugins.unavailable']()}</p>;
    }
    return (
      <section className="ext-settings">
        <style>{settingsStyle}</style>
        <h3>{entry.manifest.name}</h3>
        {entry.source.schema && entry.validate && (
          <SettingsForm
            key={`${pluginId}:${runtime.binding.workspaceRevision}`}
            runtime={runtime}
            id={pluginId}
            schema={localiseSchema(
              entry.source.schema,
              entry.source.translations
            )}
          />
        )}
        <PluginSlot id="settings" owner={pluginId} />
      </section>
    );
  }
  const { unsavedWork } = runtime;
  const entries = [...runtime.entries.values()].filter(
    entry => installing || !entry.source.removed
  );
  const installed = entries.filter(
    entry => entry.source.installed || entry.source.recorded
  );
  const updates = entries.filter(entry => hasUpdate(entry.source));
  const withdrawn = [...runtime.withdrawn.values()];
  const { held } = runtime.keptOff();
  const waiting = runtime.waitingForTurn;
  const deferred = !runtime.server && runtime.errors.length > 0;

  const query = filter.trim().toLowerCase();
  const visible = entries.filter(entry => {
    if (!matchesStatus(entry, statusFilter, issues.has(entry.manifest.id))) {
      return false;
    }
    const { name, id, description, contributes } = entry.manifest;
    return [
      name,
      id,
      description,
      ...contributes.commands.map(command => command.title),
    ]
      .join(' ')
      .toLowerCase()
      .includes(query);
  });

  function perform(operation: () => Promise<void>) {
    focused.current = noteFocus();
    setBusy(true);
    setIssue('');
    Promise.resolve()
      .then(operation)
      .finally(() => setBusy(false))
      .catch(error => setIssue(errorText(error)));
  }

  const comeBack = () => reloadSettings(unsavedWork, { installing, expanded });
  const reload = () => perform(comeBack);

  const checkForUpdates = () =>
    perform(async () => {
      setChecked('');
      await runtime.checkForUpdates();
      setChecked(
        runtime.published.size
          ? ''
          : t['com.affine.plugins.update.none-found']()
      );
    });

  const updateAll = () =>
    perform(async () => {
      const changes = await reviewChanges(
        runtime,
        runtime.proposeChanges(updates.map(({ manifest }) => manifest.id)),
        t['com.affine.plugins.update.review-all'](),
        t['com.affine.plugins.update.update']()
      );
      if (changes.length) {
        await runtime.applyChanges(changes);
        await comeBack();
      }
    });

  const removeWithdrawn = ({ manifest: { id, name } }: Entry) => {
    if (confirm(t['com.affine.plugins.remove-confirm']({ name }))) {
      perform(() => runtime.removeCatalogPlugin(id));
    }
  };

  const row = (entry: Entry) => {
    const id = entry.manifest.id;
    return (
      <PluginRow
        key={id}
        entry={entry}
        blocked={issues.get(id)}
        runtime={runtime}
        busy={busy}
        open={expanded === id}
        perform={perform}
        reload={comeBack}
        toggle={() => setExpanded(current => (current === id ? undefined : id))}
      />
    );
  };
  const pending = visible.filter(entry => hasUpdate(entry.source));
  const other = visible.filter(entry => !hasUpdate(entry.source));
  const ready = other.filter(entry => entry.source.installed);
  const available = other.filter(entry => !entry.source.installed);
  return (
    <section className="ext-settings" ref={section}>
      <style>{settingsStyle}</style>
      <div className="ext-head">
        <h3 ref={heading} tabIndex={-1}>
          {t['com.affine.plugins.title']()}
        </h3>
        {runtime.server && (
          <button
            aria-expanded={installing}
            onClick={() => setInstalling(v => !v)}
          >
            <Glyph
              path={installing ? 'M6 6l12 12M6 18 18 6' : 'M12 5v14M5 12h14'}
            />
            {t['com.affine.plugins.add']()}
          </button>
        )}
      </div>
      <WorkspaceExtensionSettings runtime={runtime} busy={busy} />
      <p>
        {t['com.affine.plugins.enabled-count']({
          enabled: String(
            installed.filter(entry => isEnabled(entry.status)).length
          ),
          total: String(installed.length),
        })}
      </p>
      {runtime.server?.value && (
        <div className="ext-choices">
          <button disabled={busy} onClick={checkForUpdates}>
            {t['com.affine.plugins.update.check']()}
          </button>
          <span role="status">{checked}</span>
        </div>
      )}
      {(runtime.published.size > 0 || runtime.reloadNeeded) && (
        <div className="ext-line">
          <p role="status">
            {runtime.published.size > 0
              ? t['com.affine.plugins.update.found']({
                  total: String(runtime.published.size),
                })
              : t['com.affine.plugins.update.reload']()}
          </p>
          <button disabled={busy} onClick={reload}>
            {t['com.affine.plugins.reload']()}
          </button>
        </div>
      )}
      {runtime.needsReload && (
        <button onClick={reload}>
          {t['com.affine.plugins.reload-editors']()}
        </button>
      )}

      {held.length > 0 && (
        <div className="ext-line" data-kept-off>
          <p>{t['com.affine.plugins.unclear-notice']()}</p>
          <button
            disabled={busy}
            onClick={() =>
              perform(async () => {
                await runtime.turnOnAgain(held);
                await comeBack();
              })
            }
          >
            {t['com.affine.plugins.start-again']()}
          </button>
        </div>
      )}

      {waiting.length > 0 && (
        <p data-in-turn>
          {t['com.affine.plugins.in-turn']({
            names: waiting.map(({ manifest }) => manifest.name).join(', '),
          })}
        </p>
      )}

      {runtime.reviewSharedData && (
        <div className="ext-line">
          <p>{t['com.affine.plugins.shared-data.notice']()}</p>
          <button onClick={runtime.reviewSharedData}>
            {t['com.affine.plugins.shared-data.review']()}
          </button>
        </div>
      )}
      <ServerStore
        runtime={runtime}
        perform={perform}
        busy={busy}
        reload={comeBack}
      />
      {runtime.server && installing && (
        <TrustedServer
          server={runtime.server}
          perform={perform}
          busy={busy}
          reload={comeBack}
        />
      )}
      {runtime.server && installing && (
        <DeveloperMode
          runtime={runtime}
          perform={perform}
          busy={busy}
          reload={comeBack}
        />
      )}
      {issue && <p role="alert">{issue}</p>}
      {entries.length > 0 && (
        <div className="ext-line">
          <input
            type="search"
            aria-label={t['com.affine.plugins.search']()}
            placeholder={t['com.affine.plugins.search-placeholder']()}
            value={filter}
            onChange={event => setFilter(event.target.value)}
          />
          <select
            aria-label={t['com.affine.plugins.filter']()}
            value={statusFilter}
            onChange={event => setStatusFilter(event.target.value)}
          >
            <option value="all">{t['com.affine.plugins.filter.all']()}</option>
            {updates.length > 0 && (
              <option value="updates">
                {t['com.affine.plugins.update.filter']({
                  total: String(updates.length),
                })}
              </option>
            )}
            <option value="enabled">
              {t['com.affine.plugins.filter.enabled']()}
            </option>
            <option value="disabled">
              {t['com.affine.plugins.filter.disabled']()}
            </option>
            <option value="issues">
              {t['com.affine.plugins.filter.issues']()}
            </option>
          </select>
        </div>
      )}
      {runtime.errors.map((error, i) => (
        <p role="alert" key={i}>
          {String(error)}
        </p>
      ))}
      {deferred && (
        <button onClick={reload}>{t['com.affine.plugins.reload']()}</button>
      )}
      {!visible.length && !withdrawn.length && !deferred && (
        <p className="ext-empty" data-none={!entries.length || undefined}>
          {entries.length
            ? t['com.affine.plugins.no-match']()
            : // An error above says already why there are none.
              !runtime.errors.length && t['com.affine.plugins.empty-server']()}
        </p>
      )}

      {pending.length > 0 && (
        <div className="ext-line">
          <h4 role="status">
            {t['com.affine.plugins.update.available']({
              total: String(pending.length),
            })}
          </h4>
          {updates.length > 1 && (
            <button disabled={busy} onClick={updateAll}>
              {t['com.affine.plugins.update.review-all']()}
            </button>
          )}
        </div>
      )}
      {pending.map(row)}
      {pending.length > 0 && ready.length > 0 && (
        <h4>{t['com.affine.plugins.update.installed']()}</h4>
      )}
      {ready.map(row)}
      {withdrawn.length > 0 && (
        <h4>{t['com.affine.plugins.update.withdrawn']()}</h4>
      )}
      {withdrawn.map(entry => {
        const { id, name, version } = entry.manifest;
        return (
          <article key={id} data-plugin={id} data-withdrawn>
            <div className="ext-summary">
              <span className="ext-info">
                <strong>
                  {name}{' '}
                  {!entry.source.unread && <small dir="ltr">{version}</small>}
                </strong>
                <small>{t['com.affine.plugins.update.withdrawn-help']()}</small>
              </span>
              <button
                className="ext-danger"
                disabled={busy}
                aria-label={`${t['com.affine.plugins.remove']()} ${name}`}
                onClick={() => removeWithdrawn(entry)}
              >
                {t['com.affine.plugins.remove']()}
              </button>
            </div>
          </article>
        );
      })}
      {available.length > 0 && <h4>{t['com.affine.plugins.available']()}</h4>}
      {available.map(row)}
      {installing && <UnlistedPluginData runtime={runtime} />}
      <div className="ext-help">
        <small>{t['com.affine.plugins.help']()}</small>
        <small>{t['com.affine.plugins.trust']()}</small>
      </div>
    </section>
  );
}
