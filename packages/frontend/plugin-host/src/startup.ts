import { I18n } from '@affine/i18n';

import type { Desktop } from '../types/preload';
import { readJSON } from './boot-guard';
import {
  cachedSource,
  type Client,
  descriptorKey,
  discover,
  discoverDeployment,
  earlierManifest,
  listedRevisions,
  listedSources,
  type Listing,
  pruneFiles,
  type SavedReferences,
} from './catalog';
import {
  catalogTransition,
  whenFilesUnused,
  whileUsingFiles,
} from './catalog-lock';
import { errorText, type ErrorTexts, LateText, PluginError } from './errors';
import { localise } from './i18n';
import {
  hostIssue,
  identifier,
  type Manifest,
  type Platform,
} from './manifest';
import type { DownloadOptions, Source, StorageWatcher } from './plugin';
import { savedKeys } from './resource';
import {
  chooseRevision,
  readDecision,
  rememberedWithdrawn,
  rememberRevoked,
  rememberWithdrawn,
  revokedIssue,
  revokedKey,
} from './revisions';
import { sdkVersion } from './sdk-version';
import {
  assertSession,
  readSession,
  sessionAccount,
  unreachableReasons,
} from './session';
import { publisherProblem, publisherStorageKey } from './signature';

export const trustedServerKey = 'affine:trusted-plugin-server';

// Followed by a plugin's base URL. The value is the revision that an account
// began to download after the last removal and has not approved yet.
const unfinishedKey = 'affine:unfinished-plugin:';

// The server root defaults to /plugins/. A directory or an index URL can
// select a catalog mounted under any HTTPS path.
export function catalogRoot(value: string) {
  if (!/^https:\/\/[^/\\\s]/i.test(value) || /[\\?#\s]/.test(value)) {
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  if (url.username || url.password) {
    return;
  }
  if (url.pathname === '/') {
    return new URL('/plugins/', url).href;
  }
  if (url.pathname.endsWith('/index.json')) {
    return new URL('.', url).href;
  }
  return url.href.endsWith('/') ? url.href : url.href + '/';
}

// Accounts share this device's saved files. Read every account's choices so
// one account's cleanup cannot delete what another still needs.
function savedReferences(): SavedReferences {
  const roots = new Set<string>();
  const approvals = new Set<string>();
  const removed = new Set<string>();
  const unfinished = new Set<string>();
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index) ?? '';
    const value = localStorage.getItem(key) ?? '';
    if (key === trustedServerKey || key.endsWith(`:${trustedServerKey}`)) {
      const root = catalogRoot(value);
      if (root) {
        roots.add(root);
      }
    } else if (key.startsWith(unfinishedKey)) {
      unfinished.add(value);
    } else if (/^extensions:.+:(enabled|rollback|pin|hold):[^:]+$/.test(key)) {
      for (const [approval] of value.matchAll(/sha256:[a-f\d]{64}/g)) {
        approvals.add(approval);
      }
      // This decision stays until the account installs the plugin again.
      if (value.startsWith('removed:')) {
        removed.add(value.slice('removed:'.length));
      }
    }
  }
  return { roots, approvals, removed, unfinished };
}

function sessionChecks(account?: string) {
  async function checkSession() {
    if (account !== undefined) {
      assertSession(await readSession(), account);
    }
  }
  let imports: Promise<void> | undefined;
  return {
    checkSession,
    /**
     * Every import of one page load shares this lookup. Discovery has already
     * confirmed the account, and the session is read again before activation,
     * so only a confirmed change stops an import. A failed lookup does not.
     */
    checkImport() {
      imports ??= (async () => {
        if (account === undefined) {
          return;
        }
        const session = await readSession({ retry: false });
        if (session.kind !== 'unreachable') {
          assertSession(session, account);
        }
      })();
      return imports;
    },
  };
}

function catalogServer(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  client: Client,
  account?: string
) {
  const value = storage.getItem(trustedServerKey) ?? '';
  let lastSaved = value;
  const { checkSession, checkImport } = sessionChecks(account);
  function checkServer() {
    if ((storage.getItem(trustedServerKey) ?? '') !== value) {
      throw new PluginError('stale', 'Catalog changed. Reload to retry.');
    }
  }
  return {
    value,
    checkServer,
    /** What this catalog lists now. Reads its index and nothing else. */
    async listed() {
      const root = catalogRoot(value);
      return root ? listedRevisions(root, client) : undefined;
    },
    /** The catalog of another server, if it lists a plugin that can run here. */
    async offered(address: string) {
      const root = catalogRoot(address);
      const listed = root ? await listedRevisions(root, client) : undefined;
      const revisions = [...(listed?.revisions.values() ?? [])];
      return revisions.some(({ unusable }) => !unusable) ? root : undefined;
    },
    /** Delete saved revisions that no account needs. */
    pruneFiles: () =>
      catalogTransition(() =>
        whenFilesUnused(async () => {
          const references = savedReferences();
          // Another window may have changed the catalog since this start.
          if (references.roots.has(catalogRoot(value) ?? '')) {
            await pruneFiles(references);
          }
        })
      ),
    /**
     * Delete one removed plugin's files. The caller holds the catalog lock.
     * The next start deletes what other windows save or still use now.
     */
    async removeFiles(base: string) {
      localStorage.removeItem(unfinishedKey + base);
      await whenFilesUnused(() => pruneFiles(savedReferences(), base));
    },
    async checkInstall() {
      await checkSession();
      checkServer();
    },
    checkImport,
    async save(address: string) {
      if (address && !catalogRoot(address)) {
        throw new Error('Invalid HTTPS catalog');
      }
      const expected = lastSaved;
      await catalogTransition(async () => {
        await checkSession();
        if ((storage.getItem(trustedServerKey) ?? '') !== expected) {
          throw new Error('Catalog changed. Reload to retry.');
        }
        if (address) {
          storage.setItem(trustedServerKey, address);
        } else {
          storage.removeItem(trustedServerKey);
        }
        lastSaved = address;
      });
    },
  };
}

export type CatalogServer = ReturnType<typeof catalogServer>;

const shiftWindowMs = 200;
const resumeKey = 'affine:plugins-on';

function shiftPressedAtStartup() {
  return new Promise<boolean>(resolve => {
    function finish(pressed: boolean) {
      clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
      resolve(pressed);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.shiftKey) {
        finish(true);
      }
    }

    const timer = setTimeout(() => finish(false), shiftWindowMs);
    window.addEventListener('keydown', onKeyDown);
  });
}

export async function isSafeMode(api?: Desktop) {
  if (new URLSearchParams(location.search).get('plugins') === 'off') {
    return true;
  }
  if (!api || sessionStorage.getItem(resumeKey)) {
    return false;
  }
  return (await api.safeMode()) || shiftPressedAtStartup();
}

/** Leave safe mode. On desktop its cause lasts until the app is closed. */
export function restartWithPlugins() {
  const url = new URL(location.href);
  sessionStorage.setItem(resumeKey, '1');
  if (url.searchParams.has('plugins')) {
    url.searchParams.delete('plugins');
    location.replace(url);
  } else {
    location.reload();
  }
}

export function accountStorage() {
  let account = 'local';
  // Present the build's immutable decisions to the normal grant, record and
  // isolated-program checks. Never save them as a user's catalog approvals.
  let packaged: Map<string, string> | undefined;
  function writable(key: string) {
    if (packaged && key.startsWith('enabled:')) {
      throw new PluginError(
        'unavailable',
        'Plugins are supplied by this build.'
      );
    }
  }

  function scopedKey(key: string, owner = account) {
    return `extensions:${owner}:${key}`;
  }

  return {
    useDeployment(sources: readonly Source[]) {
      if (packaged) throw new Error('Deployment already loaded');
      packaged = new Map(
        sources.map(({ manifest, approval }) => [
          `enabled:${(manifest as Manifest).id}`,
          approval,
        ])
      );
    },
    setAccount(id: string) {
      account = id;
    },
    getItem(key: string, owner?: string) {
      if (packaged && key.startsWith('enabled:'))
        return packaged.get(key) ?? null;
      return localStorage.getItem(scopedKey(key, owner));
    },
    setItem(key: string, value: string, owner?: string) {
      writable(key);
      localStorage.setItem(scopedKey(key, owner), value);
    },
    removeItem(key: string) {
      writable(key);
      localStorage.removeItem(scopedKey(key));
    },
    keys() {
      const scope = scopedKey('');
      const keys = Array.from(
        { length: localStorage.length },
        (_, index) => localStorage.key(index) ?? ''
      )
        .filter(key => key.startsWith(scope))
        .map(key => key.slice(scope.length));
      return packaged
        ? [
            ...keys.filter(key => !key.startsWith('enabled:')),
            ...packaged.keys(),
          ]
        : keys;
    },
    /** Report what other windows save for the current account. */
    watch(changed: StorageWatcher) {
      if (typeof window === 'undefined') {
        return;
      }
      window.addEventListener('storage', event => {
        const scope = scopedKey('');
        if (
          event.storageArea === localStorage &&
          event.key?.startsWith(scope)
        ) {
          changed(
            event.key.slice(scope.length),
            event.oldValue,
            event.newValue
          );
        }
      });
    },
    /** Remove this key for every account on the device. */
    forget(key: string) {
      const keys = Array.from({ length: localStorage.length }, (_, index) =>
        localStorage.key(index)
      );
      for (const saved of keys) {
        if (saved?.startsWith('extensions:') && saved.endsWith(`:${key}`)) {
          localStorage.removeItem(saved);
        }
      }
    },
  };
}

/**
 * The key that signed what the user approves first is the one that later
 * releases must have. Only `forgetPublisher` removes it, or removing the plugin.
 */
function rememberPublisher(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  id: string,
  publisher: Source['publisher'],
  approving = false
) {
  const known = storage.getItem(publisherStorageKey(id));
  // An empty value says that the user accepted an unsigned release. Only a
  // new approval, and no revision approved before it, names a key again.
  if (publisher?.verified && (approving ? !known : known === null)) {
    storage.setItem(publisherStorageKey(id), publisher.key);
  }
}

const approvedAtKey = (id: string) => `approved-at:${id}`;

/** When each approval was given. Two of them can have the same version. */
function approvalTimes(storage: Pick<Storage, 'getItem'>, id: string) {
  const times = readJSON<Record<string, number>>(storage, approvedAtKey(id));
  return new Map(Object.entries(times ?? {}));
}

/** Only for the revision that runs and the one to go back to. */
function noteApproval(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  id: string,
  approval: string
) {
  const times = approvalTimes(storage, id);
  const previous = storage.getItem(`rollback:${id}`);
  // The user goes back to a version from before this device noted the time.
  if (times.has(approval) || approval === previous) {
    return;
  }
  const kept = [...times].filter(([key]) => key === previous);
  storage.setItem(
    approvedAtKey(id),
    JSON.stringify(Object.fromEntries([...kept, [approval, Date.now()]]))
  );
}

export function setSourceEnabled(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  id: string,
  enabled: boolean,
  source: Source
) {
  // A developer build leaves every normal decision as it is.
  if (source.decide) {
    source.decide(enabled);
    return;
  }
  // Turning a plugin off approves nothing, so it remembers no key.
  if (enabled) {
    rememberPublisher(storage, id, source.publisher, true);
  }
  if (
    source.previousApproval &&
    // Turning off a plugin whose update waits concerns the approved version.
    source.previousApproval !== source.approval
  ) {
    storage.setItem(`rollback:${id}`, source.previousApproval);
    // The user chose the server's version over the one kept until now.
    storage.removeItem(`hold:${id}`);
    storage.removeItem(`pin:${id}`);
  }
  const value = enabled ? source.approval : `disabled:${source.approval}`;
  storage.setItem(`enabled:${id}`, value);
  if (enabled) {
    noteApproval(storage, id, source.approval);
  }
  const unfinished = unfinishedKey + source.base;
  if (localStorage.getItem(unfinished) === source.approval) {
    localStorage.removeItem(unfinished);
  }
}

type Selection = {
  root: string;
  featureOverrides?: Client['featureOverrides'];
  platform: Platform;
  version?: string;
  storage: ReturnType<typeof accountStorage>;
  server: CatalogServer;
  listing: Listing;
};

async function selectRevision(
  current: Source,
  saved: string | null,
  {
    root,
    platform,
    version,
    storage,
    server,
    listing,
    featureOverrides,
  }: Selection
) {
  const { id } = current.manifest as Manifest;
  const decision = readDecision(saved);
  const { approval } = decision;
  const revoked = new Set(listing.revoked.get(id));
  // What the user has approved tells which key to expect, also from before
  // this device remembered keys.
  if (approval === current.approval) {
    rememberPublisher(storage, id, current.publisher);
  }
  if (approval && listing.fresh) {
    rememberRevoked(storage, id, [...revoked], true);
  } else if (approval) {
    const remembered = storage.getItem(revokedKey(id))?.split(' ');
    remembered?.forEach(hash => revoked.add(hash));
  }
  const describe = (source: Source, approved: boolean) => {
    source.revoked = [...revoked].some(hash => source.hashes?.has(hash));
    // A key is expected only of what would replace an approved release.
    const problem =
      approved || !approval
        ? undefined
        : publisherProblem(
            storage.getItem(publisherStorageKey(id)),
            source.publisher
          );
    source.publisherIssue = problem?.kind;
    const issue =
      problem?.reason ??
      hostIssue(
        source.manifest as Manifest,
        platform,
        version,
        featureOverrides
      );
    return { approval: source.approval, revoked: source.revoked, issue };
  };
  const changed = !!approval && approval !== current.approval;
  const previous =
    approval && (changed ? approval : storage.getItem(`rollback:${id}`));
  const cached =
    previous && previous !== current.approval
      ? await cachedSource(root, id, previous).catch(() => undefined)
      : undefined;
  // It was approved, as is every revision that rollback leads to.
  if (cached && changed) {
    rememberPublisher(storage, id, cached.publisher);
  }
  const savedRevision = cached && describe(cached, true);
  const listed = describe(current, approval === current.approval);
  const { run, why, offer, canHold } = chooseRevision({
    decision,
    hold: changed ? storage.getItem(`hold:${id}`) : null,
    pin: changed ? storage.getItem(`pin:${id}`) : null,
    listed,
    saved: savedRevision,
  });
  const selected = run === 'saved' && cached ? cached : current;
  selected.why = why;
  selected.recorded = !!approval;
  if (selected === current && changed) {
    // Known even if its files are gone, so that it can still be switched off.
    current.previousApproval = approval;
    current.previousManifest = cached
      ? localise(
          structuredClone(cached.manifest as Manifest),
          cached.translations
        )
      : await earlierManifest(root, id, approval).catch(() => undefined);
    current.updateFrom = current.previousManifest?.version;
  }
  const check = () => {
    if (
      storage.getItem(`enabled:${id}`) !== selected.savedApproval ||
      readDecision(selected.savedApproval).approval !== approval
    ) {
      throw new PluginError(
        'stale',
        'Plugin approval changed. Reload to retry.'
      );
    }
  };
  if (cached && canHold) {
    selected.keep = {
      version: (cached.manifest as Manifest).version,
      approvedAt: approvalTimes(storage, id).get(cached.approval),
      hashes: cached.hashes,
      apply: validate =>
        catalogTransition(async () => {
          await server.checkInstall();
          validate();
          check();
          storage.setItem(`hold:${id}`, cached.approval);
        }),
    };
  }
  if (!cached || !offer) {
    return selected;
  }
  const alternate = offer === 'update' ? current : cached;
  const save = (enable = !selected.savedApproval?.startsWith('disabled:')) => {
    storage.removeItem(`hold:${id}`);
    if (offer === 'update') {
      storage.removeItem(`pin:${id}`);
      storage.setItem(`rollback:${id}`, cached.approval);
    } else {
      storage.setItem(`pin:${id}`, `${cached.approval}:${current.approval}`);
    }
    storage.removeItem(`plugin:${id}:failures`);
    setSourceEnabled(storage, id, enable, alternate);
  };
  const download = async (options?: DownloadOptions) => {
    await alternate.verifyFiles?.(options);
  };
  selected.alternate = {
    action: offer === 'update' ? 'Update' : 'Roll back',
    manifest: localise(
      structuredClone(alternate.manifest as Manifest),
      alternate.translations
    ),
    translations: alternate.translations,
    approval: alternate.approval,
    approvedAt: approvalTimes(storage, id).get(alternate.approval),
    hashes: alternate.hashes,
    publisher: alternate.publisher,
    publisherIssue: alternate.publisherIssue,
    issue: alternate.revoked
      ? revokedIssue
      : offer === 'update'
        ? listed.issue
        : undefined,
    download,
    check,
    save,
    async apply(validate, options) {
      await server.checkInstall();
      await whileUsingFiles(async () => {
        await download(options);
        await catalogTransition(async () => {
          await server.checkInstall();
          options?.signal?.throwIfAborted();
          validate?.();
          check();
          save();
        });
      });
    },
  };
  return selected;
}

/**
 * Installed plugins that the catalog of this server no longer lists. Their code
 * never loads. Settings says so and can remove them with their data.
 */
async function findWithdrawn({ root, platform, storage, listing }: Selection) {
  const missing = storage.keys().flatMap(key => {
    const id = key.replace(/^enabled:/, '');
    const decision = storage.getItem(key);
    const { approval } = readDecision(decision);
    return id !== key &&
      approval &&
      !listing.ids.has(id) &&
      identifier.safeParse(id).success
      ? [{ id, decision, approval }]
      : [];
  });
  const keys = missing.length
    ? new Set(await savedKeys(root).catch(() => []))
    : undefined;
  const withdrawn: Source[] = [];
  for (const { id, decision, approval } of missing) {
    // An approval of another server's plugin stays as it is for that server.
    if (!keys?.has(descriptorKey(new URL(`${id}/`, root).href, approval))) {
      continue;
    }
    if (listing.fresh) {
      rememberWithdrawn(storage, id, `${root}${id}/`, true);
    }
    // The user kept a version of what the server offers. It offers none now. A
    // catalog that is missing as a whole can be a fault, and says nothing.
    if (listing.fresh && !listing.missing) {
      storage.removeItem(`hold:${id}`);
      storage.removeItem(`pin:${id}`);
    }
    const source =
      (await cachedSource(root, id, approval).catch(() => undefined)) ??
      unreadSource(root, id, approval, platform);
    source.savedApproval = decision;
    source.recorded = true;
    withdrawn.push(source);
  }
  return withdrawn;
}

/** What can still be switched off when nothing but its approval is left. */
function unreadSource(
  root: string,
  id: string,
  approval: string,
  platform: Platform
): Source {
  return {
    unread: true,
    manifest: {
      id,
      name: id,
      version: '0.0.0',
      sdkVersion,
      tier: 'stable',
      main: 'dist/renderer.js',
      platforms: [platform],
    },
    approval,
    base: new URL(`${id}/`, root).href,
    installed: false,
    enabled: false,
    assets: new Map(),
    load: () =>
      Promise.reject(new PluginError('unavailable', 'Plugins are off')),
  };
}

/**
 * Approved plugins that the saved catalog does not have, for example because
 * storage was full. A normal start gets them from the server and runs them, so
 * safe mode has to ask it too. Without an answer, any of them may run.
 */
async function findApproved(
  root: string,
  client: Client,
  storage: ReturnType<typeof accountStorage>,
  known: Source[],
  errors: ErrorTexts
) {
  const found = new Set(
    known
      .filter(({ installed }) => installed)
      .map(({ manifest }) => (manifest as Manifest).id)
  );
  const missing = new Map<string, string>();
  for (const key of storage.keys()) {
    const id = key.replace(/^enabled:/, '');
    const approval = storage.getItem(key)?.replace(/^disabled:/, '') ?? '';
    if (
      id !== key &&
      !found.has(id) &&
      identifier.safeParse(id).success &&
      /^sha256:[a-f\d]{64}$/.test(approval)
    ) {
      missing.set(id, approval);
    }
  }
  if (!missing.size) {
    return [];
  }
  const { platform } = client;
  const listed = await listedSources(
    root,
    new Set(missing.keys()),
    client
  ).catch(error => {
    errors.push(
      new LateText(() =>
        I18n['com.affine.plugins.catalog-unavailable']({
          reason: errorText(error),
        })
      )
    );
    return undefined;
  });
  return Promise.all(
    [...missing]
      .filter(([id]) => !listed || listed.has(id))
      .map(
        async ([id, approval]) =>
          listed?.get(id) ??
          (await cachedSource(root, id, approval).catch(() => undefined)) ??
          unreadSource(root, id, approval, platform)
      )
  );
}

export async function discoverSources(
  platform: Platform,
  storage: ReturnType<typeof accountStorage>,
  errors: ErrorTexts,
  {
    deployment,
    saved = false,
    version,
    featureOverrides,
  }: {
    featureOverrides?: Client['featureOverrides'];
    /** Set only by a build that supplies its own packages. */
    deployment?: () => Promise<unknown>;
    /** Safe mode: use the catalog of the last start and load no plugin files. */
    saved?: boolean;
    /** The version of AFFiNE, to tell which updates cannot run here. */
    version?: string;
  } = {}
) {
  const web = platform === 'web' || platform === 'mobile';
  // Resolve the account before reading its selected server. Never probe a
  // default URL, the application bundle or a previous desktop installation.
  const session = web ? await readSession() : undefined;
  if (session?.kind === 'unreachable') {
    errors.push(
      `Plugin loading deferred: session unavailable (${unreachableReasons[session.reason]}). Reload to retry.`
    );
    return { sources: [] };
  }
  const account = session && sessionAccount(session);
  if (account !== undefined) {
    storage.setAccount(account);
  }
  const client = { platform, version, featureOverrides };
  if (deployment) {
    const sources = await discoverDeployment(
      await deployment(),
      client,
      errors
    );
    // Loading the chunk can take long enough for an account switch. This
    // check must not consume the separate check shared by actual imports.
    if (account !== undefined) {
      assertSession(await readSession({ retry: false }), account);
    }
    storage.useDeployment(sources);
    const { checkImport, checkSession } = sessionChecks(account);
    for (const source of sources) {
      const { id } = source.manifest as Manifest;
      source.checkSession = checkSession;
      source.checkImport = checkImport;
      source.checkApproval = () => {
        if (storage.getItem(`enabled:${id}`) !== source.approval) {
          throw new PluginError(
            'stale',
            'Deployment changed. Reload to retry.'
          );
        }
      };
    }
    return { sources, account };
  }
  const settings = web ? storage : localStorage;
  const server = catalogServer(settings, client, account);
  const root = catalogRoot(server.value);
  if (!root) {
    return { sources: [], account, server };
  }
  let sources: Source[];
  let listing: Listing = { ids: new Set(), revoked: new Map() };
  try {
    sources = await discover(root, errors, {
      client,
      saved,
      onListing: value => (listing = value),
      async installed(id) {
        const approval = storage
          .getItem(`enabled:${id}`)
          ?.replace(/^disabled:/, '');
        return approval ? cachedSource(root, id, approval) : undefined;
      },
    });
  } catch (error) {
    errors.push(new LateText(() => errorText(error)));
    return { sources: [], account, server };
  }
  if (web) {
    // The account was confirmed moments ago. Only a confirmed change stops
    // startup here; the session is read again before any plugin activates.
    const latest = await readSession({ retry: false });
    if (latest.kind !== 'unreachable' && sessionAccount(latest) !== account) {
      errors.push('Plugin loading deferred: session changed. Reload to retry.');
      return { sources: [] };
    }
  }
  if (settings.getItem(trustedServerKey) !== server.value) {
    errors.push('Plugin loading deferred: catalog changed. Reload to retry.');
    return { sources: [] };
  }
  const ids = new Set(listing.ids);
  for (const id of rememberedWithdrawn(storage, root)) {
    if (listing.fresh && ids.has(id)) {
      rememberWithdrawn(storage, id, `${root}${id}/`, false);
    } else {
      // The saved catalog is from before the server withdrew this plugin.
      ids.delete(id);
    }
  }
  listing = { ...listing, ids };
  sources = sources.filter(({ manifest }) =>
    ids.has((manifest as Manifest).id)
  );
  const selection: Selection = {
    root,
    featureOverrides,
    platform,
    version,
    storage,
    server,
    listing,
  };
  const select = async (current: Source) => {
    const { id } = current.manifest as Manifest;
    const { base, approval, verifyFiles } = current;
    if (verifyFiles) {
      // A download that is interrupted now continues after a restart.
      current.verifyFiles = options => {
        localStorage.setItem(unfinishedKey + base, approval);
        return verifyFiles(options);
      };
    }
    const saved = storage.getItem(`enabled:${id}`);
    const source = await selectRevision(current, saved, selection);
    source.savedApproval = saved;
    source.installed = readDecision(saved).approval === source.approval;
    source.enabled = saved === source.approval && !source.revoked;
    source.removed = saved === `removed:${source.base}`;
    source.checkSession = server.checkInstall;
    source.checkImport = server.checkImport;
    // Another tab can disconnect or revoke approval during a slow download.
    source.checkApproval = () => {
      server.checkServer();
      if (storage.getItem(`enabled:${id}`) !== source.approval) {
        throw new PluginError(
          'stale',
          'Plugin approval changed. Reload to retry.'
        );
      }
    };
    return source;
  };
  sources = await Promise.all(sources.map(select));
  if (saved) {
    const found = await findApproved(root, client, storage, sources, errors);
    const ids = new Set(found.map(({ manifest }) => (manifest as Manifest).id));
    sources = [
      ...sources.filter(({ manifest }) => !ids.has((manifest as Manifest).id)),
      ...(await Promise.all(found.map(select))),
    ];
  }
  const withdrawn = saved ? [] : await findWithdrawn(selection);
  return { sources, withdrawn, account, server };
}
