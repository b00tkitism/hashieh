import { I18n } from '@affine/i18n';

import { isDeployment } from './deployment-mode';
import type { Host } from './host';
import { type Entry, hasUpdate } from './plugin';
import { notify } from './ui';

/** How often a window that stays open asks the server for its index. */
const checkEveryMs = 60 * 60_000;

const kinds = [
  'revoked',
  'withdrawn',
  'paused',
  'available',
  'published',
] as const;
type Kind = (typeof kinds)[number];

/** Names of one kind of news, for a person. */
function describe(kind: Kind, names: string) {
  switch (kind) {
    case 'revoked':
      return I18n['com.affine.plugins.update.notice.revoked']({ names });
    case 'withdrawn':
      return I18n['com.affine.plugins.update.notice.withdrawn']({ names });
    case 'paused':
      return I18n['com.affine.plugins.update.notice.paused']({ names });
    case 'available':
      return I18n['com.affine.plugins.update.notice.available']({ names });
    case 'published':
      return I18n['com.affine.plugins.update.notice.published']({ names });
  }
}

/** Plugins with a version that waits for the user, here or after a reload. */
export function countUpdates({ entries, published }: Host) {
  if (isDeployment()) return 0;
  return [...entries].filter(
    ([id, { source }]) => hasUpdate(source) || published.has(id)
  ).length;
}

/** What is new about an installed plugin, and the revision it is about. */
function news(host: Host, entry: Entry): [Kind, string] | undefined {
  const { source, manifest } = entry;
  // The user has turned it off, so nothing changed for them.
  if (!source.recorded || source.savedApproval?.startsWith('disabled:')) {
    return;
  }
  const { approval } = source;
  if (source.revoked || source.why === 'revoked') {
    return ['revoked', source.previousApproval ?? approval];
  }
  if (host.withdrawn.has(manifest.id) || host.unlisted.has(manifest.id)) {
    return ['withdrawn', approval];
  }
  const published = host.published.get(manifest.id);
  if (published) {
    return ['published', published.approval];
  }
  if (hasUpdate(source)) {
    return source.installed
      ? ['available', source.alternate?.approval ?? approval]
      : ['paused', approval];
  }
  return;
}

/**
 * Tell the user about updates, once per revision, and look for new ones when
 * they come back to a window that has been open for a while.
 */
export function connectUpdates(host: Host, openSettings: () => unknown) {
  const controller = new AbortController();
  const { signal } = controller;
  const seen = new Set<string>();
  const shown = new Map<Kind, Set<string>>();
  let notice: ReturnType<typeof notify> | undefined;

  function isNew(id: string, key: string) {
    const name = `notified:${id}`;
    if (seen.has(id + key) || host.storage.getItem(name) === key) {
      return false;
    }
    seen.add(id + key);
    try {
      host.storage.setItem(name, key);
    } catch (error) {
      // Storage is full. The next start says it again.
      console.warn(error);
    }
    return true;
  }

  function announce() {
    // Nobody can review plugins from a published page.
    if (
      isDeployment() ||
      signal.aborted ||
      !host.binding.current ||
      host.isShared
    ) {
      return;
    }
    let changed = false;
    for (const entry of [
      ...host.entries.values(),
      ...host.withdrawn.values(),
    ]) {
      const [kind, approval] = news(host, entry) ?? [];
      // One version is one piece of news, unless the plugin stops for it.
      const key =
        kind === 'available' || kind === 'published' ? 'update' : kind;
      if (kind && isNew(entry.manifest.id, `${key}:${approval}`)) {
        shown.set(
          kind,
          (shown.get(kind) ?? new Set()).add(entry.manifest.name)
        );
        changed = true;
      }
    }
    if (host.lists) {
      shown.clear();
      return;
    }
    if (!changed) {
      return;
    }
    const message = kinds
      .flatMap(kind => {
        const names = shown.get(kind);
        return names ? [describe(kind, [...names].join(', '))] : [];
      })
      .join('\n');
    const options = {
      kind: 'warning',
      durationMs: null,
      action: {
        label: I18n['com.affine.plugins.update.review'](),
        run: openSettings,
      },
    } as const;
    if (notice) {
      notice.update(message, options);
      return;
    }
    notice = notify(message, options, () => {
      notice = undefined;
      shown.clear();
    });
  }

  let checked = Date.now();
  async function check() {
    if (
      document.visibilityState !== 'visible' ||
      globalThis.navigator?.onLine === false ||
      Date.now() - checked < checkEveryMs
    ) {
      return;
    }
    checked = Date.now();
    try {
      await host.checkForUpdates();
    } catch (error) {
      // The user did not ask, so a server that does not answer is no news.
      console.warn('Plugin update check:', error);
    }
  }

  const returned = () => void check();
  window.addEventListener('focus', returned, { signal });
  document.addEventListener('visibilitychange', returned, { signal });
  const subscriptions = [
    host.updates.subscribe(announce),
    host.listOpened.subscribe(() => notice?.dispose()),
    host.binding.opened.subscribe(announce),
  ];
  announce();
  return {
    dispose() {
      controller.abort();
      subscriptions.forEach(unsubscribe => unsubscribe());
      notice?.dispose();
    },
  };
}
