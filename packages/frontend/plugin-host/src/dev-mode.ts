/**
 * Developer mode loads the plugins of a catalog on this device, such as the one
 * that `hashieh-plugin dev --serve` publishes. Each new build of an approved
 * plugin runs without a new approval until it asks for more access. The choice
 * is per account and per device. It never writes the normal approval of a
 * plugin, so leaving the mode brings the installed version back.
 */
import { I18n } from '@affine/i18n';

import { developmentListing, developmentSource } from './catalog';
import { errorText, type ErrorTexts } from './errors';
import type { Host } from './host';
import type { Manifest } from './manifest';
import type { Source } from './plugin';
import { requestedAccess } from './requested-access';
import { reviewPlugins } from './review-dialog';
import type { CatalogServer } from './startup';
import { notify } from './toasts';

const key = 'developer';

type Storage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export type Developer = {
  root: string;
  /**
   * What the user approved for each plugin, and whether it is turned off. One
   * that was offered and not chosen is `left`. For an approved one, `declined`
   * is the access that the user then refused for good.
   */
  plugins: Record<
    string,
    { access: string[]; off?: boolean; left?: boolean; declined?: string[] }
  >;
};

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The catalog folder of a server on this device, or undefined. Developer mode
 * accepts plain HTTP, so no other address may pass.
 */
export function loopbackRoot(value: string) {
  if (!/^http:\/\/[^/\\\s@]+(\/|$)/i.test(value) || /[\\?#\s]/.test(value)) {
    return;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return;
  }
  // Also as written: the parser would read `2130706433` as 127.0.0.1.
  const written = value.slice('http://'.length).split('/')[0];
  const host = written.replace(/:\d*$/, '').toLowerCase();
  if (!loopbackHosts.has(host) || url.hostname !== host) {
    return;
  }
  if (url.pathname.endsWith('/index.json')) {
    return new URL('.', url).href;
  }
  return url.href.endsWith('/') ? url.href : url.href + '/';
}

export function readDeveloper(storage: Storage): Developer | undefined {
  try {
    const value = JSON.parse(storage.getItem(key) ?? 'null') as Developer;
    const root = value && loopbackRoot(value.root);
    return root ? { root, plugins: { ...value.plugins } } : undefined;
  } catch {
    return undefined;
  }
}

export function writeDeveloper(storage: Storage, value?: Developer) {
  if (value) {
    storage.setItem(key, JSON.stringify(value));
  } else {
    storage.removeItem(key);
  }
}

/** Everything that a build may do which the user has to agree to. */
export function accessOf(manifest: Manifest) {
  return [
    ...(manifest.tier === 'internals'
      ? [`internals:${manifest.engines?.affine}`]
      : []),
    ...requestedAccess(manifest),
    ...Object.keys(manifest.dependencies).map(id => `dependency:${id}`),
    ...Object.keys(manifest.optionalDependencies ?? {}).map(
      id => `optionalDependency:${id}`
    ),
  ];
}

function covers(approved: string[], wanted: string[]) {
  if (approved.includes('notes.scoped') && !wanted.includes('notes.scoped'))
    return false;
  return wanted.every(
    item =>
      approved.includes(item) ||
      // What it required, it may now merely offer to use.
      approved.includes(item.replace(/ \(optional\)$/, ''))
  );
}

/** Keep the user's answer about a plugin that developer mode loaded. */
export function decideDeveloper(
  storage: Storage,
  manifest: Manifest,
  enabled: boolean
) {
  const developer = readDeveloper(storage);
  if (!developer) {
    throw new Error('Developer mode changed. Reload to retry.');
  }
  const { id } = manifest;
  // Turning it off approves nothing.
  developer.plugins[id] = enabled
    ? { access: accessOf(manifest) }
    : { access: developer.plugins[id]?.access ?? [], off: true };
  writeDeveloper(storage, developer);
}

function sameAccess(refused: string[] | undefined, wanted: string[]) {
  return (
    refused?.length === wanted.length &&
    wanted.every(item => refused.includes(item))
  );
}

/**
 * Keep these answers about the plugins that were offered together. A new one
 * that is not chosen is left out. An approved one stays undecided, unless the
 * user chose to `refuse` what it asks for.
 */
function decideAll(
  storage: Storage,
  offered: Source[],
  chosen: string[],
  refuse = false
) {
  for (const source of offered) {
    const manifest = source.manifest as Manifest;
    if (chosen.includes(manifest.id)) {
      decideDeveloper(storage, manifest, true);
      continue;
    }
    const developer = readDeveloper(storage);
    if (!developer) {
      continue;
    }
    const decision = developer.plugins[manifest.id];
    if (decision && !refuse) {
      continue;
    }
    developer.plugins[manifest.id] = decision
      ? { ...decision, declined: accessOf(manifest) }
      : { access: [], left: true };
    writeDeveloper(storage, developer);
  }
}

/** Every plugin that the server lists now, as sources that are never saved. */
export async function developerSources(
  root: string,
  storage: Storage,
  server: CatalogServer,
  errors: ErrorTexts
) {
  const ids = await developmentListing(root);
  const sources = await Promise.all(
    ids.map(async id => {
      try {
        const source = await developmentSource(root, id);
        adopt(source, root, storage, server);
        return source;
      } catch (error) {
        errors.push(`Developer plugin ${id}: ${errorText(error)}`);
        return undefined;
      }
    })
  );
  return sources.filter(source => source !== undefined);
}

function adopt(
  source: Source,
  root: string,
  storage: Storage,
  server: CatalogServer
) {
  const manifest = source.manifest as Manifest;
  if (manifest.tier === 'isolated')
    throw new Error('Install isolated programs from a verified catalog');
  const { id } = manifest;
  const access = accessOf(manifest);
  const decision = readDeveloper(storage)?.plugins[id];
  source.development = true;
  source.decide = enabled => decideDeveloper(storage, manifest, enabled);
  source.installed = source.recorded =
    !!decision && !decision.left && covers(decision.access, access);
  source.enabled = source.installed && !decision?.off;
  source.checkSession = server.checkInstall;
  source.checkImport = server.checkImport;
  source.checkApproval = () => {
    server.checkServer();
    const now = readDeveloper(storage);
    const current = now?.plugins[id];
    if (
      now?.root !== root ||
      !current ||
      current.off ||
      current.left ||
      !covers(current.access, access)
    ) {
      throw new Error('Developer mode changed. Reload to retry.');
    }
  };
}

/**
 * The time of the server's last build. Null if the server does not answer, and
 * undefined if it says nothing about builds.
 */
async function readBuild(root: string, timeout = 3000) {
  let response: Response;
  try {
    response = await fetch(new URL('revision.json', root).href, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    return null;
  }
  try {
    const { time } = response.ok ? await response.json() : {};
    return Number.isSafeInteger(time) ? (time as number) : undefined;
  } catch {
    return undefined;
  }
}

type Discovery = {
  sources: Source[];
  withdrawn?: Source[];
  server?: CatalogServer;
};

/**
 * Put the developer plugins in place of the installed ones with the same ID.
 * An installed one stays until the user has loaded the developer build, while
 * the server's build asks for what the user refused, and without a server that
 * answers.
 */
export async function withDeveloper<T extends Discovery>(
  found: T,
  storage: Storage,
  errors: ErrorTexts
) {
  const developer = readDeveloper(storage);
  const { server } = found;
  // Without a server object the session could not be confirmed.
  if (!developer || !server) {
    return { ...found, developer: undefined };
  }
  const { root } = developer;
  const build = await readBuild(root);
  let sources: Source[] = [];
  try {
    if (build !== null) {
      sources = await developerSources(root, storage, server, errors);
    }
  } catch (error) {
    errors.push(`Developer mode: ${errorText(error)}`);
  }
  if (!sources.length) {
    errors.push(
      `Developer mode: nothing was loaded from ${root}. Installed versions run instead.`
    );
  }
  const installed = new Set(
    [
      ...found.sources.filter(source => source.installed),
      ...(found.withdrawn ?? []),
    ].map(idOf)
  );
  const loaded = new Set(
    sources
      .filter(source => {
        const decision = developer.plugins[idOf(source)];
        return (
          !installed.has(idOf(source)) ||
          (!!decision && !decision.left && !refused(decision, source))
        );
      })
      .map(idOf)
  );
  return {
    ...found,
    sources: [
      ...found.sources.filter(source => !loaded.has(idOf(source))),
      ...sources.filter(source => loaded.has(idOf(source))),
    ],
    withdrawn: found.withdrawn?.filter(source => !loaded.has(idOf(source))),
    developer: {
      root,
      build,
      failed: !sources.length,
      displaced: new Set([...loaded].filter(id => installed.has(id))),
    },
  };
}

function idOf({ manifest }: Source) {
  return (manifest as Manifest).id;
}

/**
 * Whether the user refused for good what this build asks for. An approval of it
 * wins, such as one given while a dialog with the refusal was still open.
 */
function refused(
  decision: Developer['plugins'][string] | undefined,
  { manifest }: Source
) {
  const wanted = accessOf(manifest as Manifest);
  return (
    !!decision &&
    sameAccess(decision.declined, wanted) &&
    !covers(decision.access, wanted)
  );
}

const bannerStyle = `
.ext-developer {
  position: fixed;
  left: calc(8px + env(safe-area-inset-left));
  bottom: calc(8px + env(safe-area-inset-bottom));
  z-index: 1000;
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  max-width: calc(100vw - 16px);
  padding: 4px 4px 4px 12px;
  border: 1px solid var(--affine-warning-color, #b76e00);
  border-radius: 8px;
  background: var(--affine-background-overlay-panel-color, #fff);
  color: var(--affine-text-primary-color, #222);
  font: 12px/1.4 var(--affine-font-family, sans-serif);
  overflow-wrap: anywhere;
}
.ext-developer button {
  min-height: 32px;
  cursor: pointer;
}
`;

/** Always on screen while the mode is on, with the way out. */
function showBanner(leave: () => void) {
  const node = document.createElement('div');
  node.className = 'ext-developer';
  const style = document.createElement('style');
  style.textContent = bannerStyle;
  const text = document.createElement('span');
  text.setAttribute('role', 'status');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = I18n['com.affine.plugins.developer.leave']();
  button.onclick = leave;
  node.append(style, text, button);
  document.body.append(node);
  return (message: string) => {
    // A status that is set again is read out again.
    if (text.textContent !== message) {
      text.textContent = message;
    }
  };
}

/** The answers that Settings saved, and loads the page for by itself. */
const fromSettings = new WeakMap<Host, Developer | undefined>();

/** Leave from Settings, which then loads the page again. */
export function leaveDeveloper(host: Host) {
  writeDeveloper(host.storage);
  fromSettings.set(host, undefined);
}

/**
 * Ask about what a server on this device publishes, and keep the answer.
 * Resolves to false if the user declines. After true the caller loads the page
 * again, and only it asks about unsaved work.
 */
export async function connectDeveloper(
  host: Host,
  address: string,
  review = reviewDeveloper
) {
  const root = loopbackRoot(address.trim());
  if (!root) {
    throw new Error(I18n['com.affine.plugins.developer.invalid']());
  }
  const { server, storage } = host;
  if (!server) {
    throw new Error('The session could not be confirmed. Reload to retry.');
  }
  // A browser may first ask whether the app may reach this device, and the
  // request waits for the answer. The limits for catalogs are too short.
  if ((await readBuild(root, 60_000)) === null) {
    const { origin } = new URL(root);
    throw new Error(
      I18n['com.affine.plugins.developer.unreachable']({ origin })
    );
  }
  const errors: ErrorTexts = [];
  const sources = await developerSources(root, storage, server, errors);
  if (!sources.length) {
    throw new Error(errors.join('\n') || `${root} lists no plugins`);
  }
  const approved = await review(host, root, sources);
  if (!approved?.length) {
    return false;
  }
  await server.checkInstall();
  writeDeveloper(storage, { root, plugins: {} });
  decideAll(storage, sources, approved);
  fromSettings.set(host, readDeveloper(storage));
  return true;
}

/**
 * Show the banner and follow the server's builds. A build of an approved plugin
 * replaces the running one. Anything else is asked for first.
 */
export function watchDeveloper(
  host: Host,
  storage: Storage,
  {
    root,
    build,
    failed,
    displaced,
  }: {
    root: string;
    build?: number | null;
    failed: boolean;
    /** The installed plugins that developer builds replaced at the start. */
    displaced?: ReadonlySet<string>;
  },
  { interval = 1000 } = {}
) {
  const { origin } = new URL(root);
  const controller = new AbortController();
  const { signal } = controller;
  let last = build;
  // The answers that were last applied. They change here, in Settings and in
  // other windows.
  let applied = storage.getItem(key);
  // The start itself may hold back a build that needs a review.
  let unoffered = !failed;
  let notice: ReturnType<typeof notify> | undefined;
  let warned: number | undefined;
  let timer: ReturnType<typeof setTimeout>;

  // The page stays if the user keeps unsaved work. Only the next build, or a new
  // answer about the plugin, asks again, so this keeps what was asked about.
  const asked = new Map<string, string>();
  // The plugins that wait for an answer or are turned off.
  const unsettled = new Set<string>();
  let reloading: Promise<unknown> | undefined;
  const reload = () =>
    (reloading ??= host.unsavedWork
      .reload()
      .catch(console.error)
      .finally(() => (reloading = undefined)));
  // Nothing more to follow once the mode is over.
  const stop = () => {
    controller.abort();
    clearTimeout(timer);
    notice?.dispose();
  };
  const leave = () => {
    stop();
    return reload();
  };
  const show = showBanner(() => {
    writeDeveloper(storage);
    leave().catch(console.error);
  });
  const connected = () => {
    const names = [...host.entries.values()]
      .filter(({ source }) => source.development && source.installed)
      .map(({ manifest }) => manifest.name)
      .join(', ');
    show(
      names
        ? I18n['com.affine.plugins.developer.banner']({ names, origin })
        : `${I18n['com.affine.plugins.developer.title']()}: ${origin}`
    );
  };
  const unreachable = () =>
    show(I18n['com.affine.plugins.developer.offline']({ origin }));
  if (build === null) {
    unreachable();
  } else {
    connected();
  }

  async function listedNow() {
    const { server } = host;
    if (!server) {
      throw new Error('The session could not be confirmed. Reload to retry.');
    }
    return developerSources(root, storage, server, host.errors);
  }

  /**
   * Settings asks about the page itself, unless there is also a new build. The
   * user can have answered about other plugins since then.
   */
  function inSettings(id: string, time: number | undefined) {
    const answer = fromSettings.get(host)?.plugins[id];
    const now = readDeveloper(storage)?.plugins[id];
    return (
      time === last &&
      !!answer &&
      JSON.stringify(answer) === JSON.stringify(now)
    );
  }

  async function replace(sources: Source[], time: number | undefined) {
    // What only a new page brings, at this build of the server.
    const stuck = new Map<string, string>();
    const decisions = readDeveloper(storage)?.plugins;
    for (const source of sources) {
      if (signal.aborted) {
        return;
      }
      const id = idOf(source);
      const current = host.entries.get(id)?.source;
      const wanted = `${time} ${source.approval} ${source.installed}`;
      // Refused while it keeps the installed version out, which only a new page
      // brings back.
      if (
        displaced?.has(id) &&
        current?.development &&
        !current.installed &&
        refused(decisions?.[id], source)
      ) {
        stuck.set(id, wanted);
        continue;
      }
      if (
        // The same build, and no new answer about it.
        (current?.approval === source.approval &&
          current.installed === source.installed) ||
        // What was not approved replaces only a developer build that is off.
        (!source.installed &&
          (!current?.development || (current.installed && current.enabled)))
      ) {
        continue;
      }
      if (!(await host.reloadDevelopment(source))) {
        stuck.set(id, wanted);
      }
    }
    // Once for each build: the user may keep unsaved work, and an answer about
    // another plugin is no reason to ask again.
    const fresh = [...stuck].filter(([id, wanted]) => asked.get(id) !== wanted);
    fresh.forEach(([id, wanted]) => asked.set(id, wanted));
    if (fresh.some(([id]) => !inSettings(id, time))) {
      await reload();
    }
  }

  async function review(sources: Source[]) {
    // The next round applies it to the server's builds, which may be newer then.
    const answer = (chosen: string[], refuse?: boolean) => {
      if (!signal.aborted) {
        decideAll(storage, sources, chosen, refuse);
      }
    };
    // Closing the dialog answers nothing, so the next build asks again.
    const approved = await reviewDeveloper(host, root, sources, () =>
      answer([], true)
    );
    if (approved?.length) {
      answer(approved);
    }
  }

  /**
   * The plugins that the user was never asked about, and the approved ones that
   * want more. One that the user turned off or left out stays quiet, and so
   * does a refused request until the build wants something else.
   */
  function unanswered(sources: Source[]) {
    const decisions = readDeveloper(storage)?.plugins ?? {};
    return sources.filter(source => {
      const decision = decisions[idOf(source)];
      return (
        !source.installed &&
        !decision?.off &&
        !decision?.left &&
        !refused(decision, source)
      );
    });
  }

  function offer(asking: Source[]) {
    notice?.dispose();
    notice = undefined;
    if (asking.length && !signal.aborted) {
      const names = asking
        .map(source => (source.manifest as Manifest).name)
        .join(', ');
      notice = notify(I18n['com.affine.plugins.developer.access']({ names }), {
        kind: 'warning',
        durationMs: null,
        action: {
          label: I18n['com.affine.plugins.developer.review'](),
          run: () => {
            review(asking).catch(error =>
              notify(errorText(error), { kind: 'warning' })
            );
          },
        },
      });
    }
  }

  async function apply(time: number | undefined) {
    const sources = await listedNow();
    const asking = unanswered(sources);
    const decisions = readDeveloper(storage)?.plugins;
    for (const source of sources) {
      const id = idOf(source);
      if (asking.includes(source) || decisions?.[id]?.off) {
        unsettled.add(id);
      } else if (unsettled.delete(id)) {
        // Answered again, so the page is asked about again too.
        asked.delete(id);
      }
    }
    notice?.dispose();
    await replace(
      sources.filter(source => !asking.includes(source)),
      time
    );
    offer(asking);
    connected();
  }

  async function poll() {
    // Left, or connected elsewhere, in Settings or in another window.
    if (readDeveloper(storage)?.root !== root) {
      const chosen = fromSettings.get(host)?.root;
      if (fromSettings.has(host) && chosen === readDeveloper(storage)?.root) {
        stop();
      } else {
        await leave();
      }
      return;
    }
    const current = await readBuild(root);
    if (signal.aborted) {
      return;
    }
    if (current === null) {
      return unreachable();
    }
    connected();
    const answers = storage.getItem(key);
    // With nothing loaded, only a new build is worth a new page.
    if (current === last && (failed || answers === applied)) {
      if (unoffered) {
        offer(unanswered(await listedNow()));
        unoffered = false;
      }
      return;
    }
    // Nothing was loaded at this start, so only a new one can load it.
    if (failed) {
      last = current;
      await reload();
      return;
    }
    await apply(current);
    applied = answers;
    unoffered = false;
    last = current;
  }

  const schedule = () => {
    timer = setTimeout(
      () => {
        poll()
          .catch(error => {
            // The next round tries again. Say it once for each build.
            if (warned !== last) {
              warned = last ?? undefined;
              console.warn('Developer mode:', error);
            }
          })
          .finally(() => {
            if (!signal.aborted) {
              schedule();
            }
          });
      },
      document.visibilityState === 'hidden' ? interval * 5 : interval
    );
  };
  schedule();

  return { dispose: stop };
}

/**
 * The user agrees to run what this server sends. Resolves to the chosen IDs.
 * `decline` adds a way to refuse for good.
 */
export function reviewDeveloper(
  host: Host,
  root: string,
  sources: Source[],
  decline?: () => void
) {
  return reviewPlugins({
    decline: decline && {
      label: I18n['com.affine.plugins.developer.decline'](),
      run: decline,
    },
    title: I18n['com.affine.plugins.developer.review-title']({
      origin: new URL(root).origin,
    }),
    confirmLabel: I18n['com.affine.plugins.developer.load'](),
    note: I18n['com.affine.plugins.developer.review-note'](),
    items: sources.map(source => {
      const manifest = source.manifest as Manifest;
      const entry = host.entries.get(manifest.id);
      return {
        id: manifest.id,
        because: 'chosen' as const,
        manifest,
        approval: source.approval,
        base: source.base,
        previous: entry?.source.installed ? entry.manifest : undefined,
        change: entry?.source.installed ? ('rebuild' as const) : 'install',
      };
    }),
    check: () => ({ issues: [], warnings: [] }),
  });
}
