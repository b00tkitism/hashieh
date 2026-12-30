import { I18n } from '@affine/i18n';
import { compare, valid } from 'semver';

import { unlessCleaningFiles, whileUsingFiles } from './catalog-lock';
import { errorText, type ErrorTexts, LateText, PluginError } from './errors';
import {
  type FeatureOverrides,
  maxFeatureNames,
  requiredFeatures,
} from './feature-compatibility';
import { currentLanguage, Translations } from './i18n';
import {
  maxProgramBytes,
  programFile,
  readIsolatedProgram,
} from './isolated-contract';
import { fileLimit, limits } from './limits';
import {
  beforeSdk,
  hostIssue,
  identifier,
  type Manifest,
  manifest,
  path,
  type Platform,
} from './manifest';
import type { DownloadOptions, Source } from './plugin';
import {
  checked,
  digest,
  DownloadFailed,
  downloadLimits,
  fileKey,
  offline,
  prune,
  resource,
  savedKeys,
  store,
} from './resource';
import { type SavedIndex, savedIndex, updateIndex } from './saved-index';
import { sdkVersion } from './sdk-version';
import { checkSignature } from './signature';

type CatalogEntry = {
  id: string;
  enabled?: boolean;
  version?: string;
  sha256?: string;
  files: Record<string, string>;
  /**
   * Revisions that must not run anywhere, each as an approval or as the SHA-256
   * of one of its files, usually its renderer. Older clients ignore this.
   */
  revoked?: string[];
  /** See `signature.ts`. */
  signature?: string;
  /**
   * Other releases of this plugin, at most `maxReleases`, so that clients on
   * different versions of AFFiNE can share one catalog. Each client runs the
   * newest of all these that it can, and the descriptor itself, which older
   * clients read alone, if it can run none. Give the descriptor `sdkVersion`,
   * `engines` and `platforms` too; without them it counts as compatible.
   */
  releases?: unknown;
  sdkVersion?: string;
  requiredFeatures?: string[];
  engines?: { affine: string };
  platforms?: Platform[];
  /**
   * The folder, relative to the catalog, where a static server keeps the files
   * of this release. A server that picks files by `?sha256` needs none.
   */
  path?: string;
  /** This is one of the entries of `releases`. */
  released?: boolean;
};

/** What the host needs to choose a release. */
export type Client = {
  platform: Platform;
  version?: string;
  featureOverrides?: FeatureOverrides;
};

export const maxReleases = 5;

const renderer = 'dist/renderer.js';
const metadata = 'affine-plugin.json';
const stylesheet = 'dist/style.css';
const sha256 = /^[\da-f]{64}$/;

function isHTML(blob: Blob) {
  return blob.type.includes('text/html');
}

function indexURL(root: string) {
  return new URL('index.json', root).href;
}

/** Servers without a catalog may serve the SPA shell for missing paths. */
class MissingCatalog extends Error {}

/** Made for the app from before SDK 1.0, which had another manifest. */
class EarlierPlugin extends Error {}

const earlierServer = new LateText(() =>
  I18n['com.affine.plugins.earlier-server']()
);

async function parseIndex(index: Blob): Promise<unknown[]> {
  if (isHTML(index)) {
    throw new MissingCatalog(`unexpected ${index.type}`);
  }
  const entries = parseJSON(await index.text().catch(() => ''));
  if (entries === undefined) {
    throw new Error(`invalid JSON (${index.type || 'no content type'})`);
  }
  return checkEntries(entries);
}

function parseJSON(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}

function checkEntries(entries: unknown): unknown[] {
  if (!Array.isArray(entries)) {
    throw new Error('Expected plugin array');
  }
  if (entries.length > limits.plugins) {
    throw new Error('Plugin catalog too large');
  }
  return entries;
}

// Not through a Blob: reading one can fail while the page closes, and the
// cleanup would take that for an empty catalog.
function parseSaved(index: SavedIndex['value']) {
  try {
    return typeof index === 'string' ? checkEntries(parseJSON(index)) : [];
  } catch {
    return [];
  }
}

function releaseIssue(
  {
    sdkVersion: sdk,
    engines,
    platforms,
    requiredFeatures: names,
  }: CatalogEntry,
  { platform, version, featureOverrides }: Client
) {
  // The head of the catalog has not passed readEntry yet. Never walk or
  // format an unbounded or malformed list while ranking releases.
  if (
    names !== undefined &&
    (!Array.isArray(names) ||
      names.length > maxFeatureNames ||
      !requiredFeatures.safeParse(names).success)
  ) {
    return 'Invalid required features';
  }
  return hostIssue(
    {
      sdkVersion: sdk ?? sdkVersion,
      requiredFeatures: names,
      engines,
      platforms: Array.isArray(platforms) ? platforms : [platform],
    },
    platform,
    version,
    featureOverrides
  );
}

/** A release of this descriptor as a descriptor of its own. */
function releaseEntry(
  { id, enabled, revoked }: CatalogEntry,
  release: unknown
): CatalogEntry | undefined {
  const {
    version,
    sdkVersion,
    requiredFeatures: names,
    engines,
    platforms,
    files,
    sha256,
    signature,
    path: folder,
  } = (release ?? {}) as Partial<CatalogEntry>;
  if (
    !valid(version) ||
    !valid(sdkVersion) ||
    (engines !== undefined && typeof engines?.affine !== 'string') ||
    (platforms !== undefined && !Array.isArray(platforms))
  ) {
    return undefined;
  }
  const entry = {
    id,
    enabled,
    revoked,
    version,
    sdkVersion,
    requiredFeatures: names,
    engines,
    platforms,
    files: files as CatalogEntry['files'],
    sha256,
    signature,
    path: folder,
    released: true,
  };
  return readEntry(entry);
}

/**
 * The newest release that this client can run and the server did not revoke.
 * The descriptor itself if there is none, so that the usual reason shows.
 */
async function chooseRelease(
  root: string,
  entry: CatalogEntry,
  client?: Client,
  errors?: ErrorTexts
): Promise<CatalogEntry> {
  const { releases } = entry;
  // validateIntegrity() reports a list that is too long.
  if (!client || !Array.isArray(releases) || releases.length > maxReleases) {
    return entry;
  }
  const others = releases.flatMap(release => {
    const other = releaseEntry(entry, release);
    if (!other) {
      errors?.push(`Invalid release of ${entry.id}`);
    }
    return other ?? [];
  });
  const rank = ({ version }: CatalogEntry) => valid(version) ?? '0.0.0-0';
  const ranked = [entry, ...others].sort((a, b) => compare(rank(b), rank(a)));
  const compatible = ranked.filter(
    candidate => !releaseIssue(candidate, client)
  );
  const revoked = new Set(Array.isArray(entry.revoked) ? entry.revoked : []);
  const base = new URL(`${entry.id}/`, root).href;
  for (const candidate of compatible) {
    if (
      !revoked.size ||
      !(
        Object.values(candidate.files ?? {}).some(hash => revoked.has(hash)) ||
        revoked.has(await catalogApproval(base, candidate))
      )
    ) {
      return candidate;
    }
  }
  // The marketplace writes this for apps from before SDK 1.0, with a notice in
  // place of the plugin. It says nothing to other clients. A release says why.
  return entry.sdkVersion === '0.0.0'
    ? (ranked.find(({ released }) => released) ?? entry)
    : entry;
}

/**
 * The descriptor has not been checked yet. One that cannot even be compared
 * costs its own plugin, never the whole catalog.
 */
function selectRelease(...args: Parameters<typeof chooseRelease>) {
  return chooseRelease(...args).catch(() => args[1]);
}

type CatalogIndex = {
  list: CatalogEntry[];
  listing: Listing;
  /** What was read for each manifest key, so that it can be saved again. */
  manifests: Map<string, { blob: Blob; saved: boolean }>;
  /**
   * Save the catalog if startup could not, for example because storage was
   * full. False means an offline start would not find this plugin revision.
   */
  save: (entry: CatalogEntry) => Promise<boolean>;
};

function manifestKey(root: string, { id, files }: CatalogEntry) {
  return fileKey(new URL(`${id}/${metadata}`, root).href, files[metadata]);
}

/** Another window saved a catalog that it read after this one. */
function isNewer(current: SavedIndex, fetched: number, before: SavedIndex) {
  return current.id !== before.id && current.fetched > fetched;
}

/**
 * Decide when a downloaded catalog replaces the saved one. An offline start
 * shows only plugins whose manifests are saved, so those are saved first. A
 * plugin whose new manifest is missing keeps its entry from the saved catalog
 * until this window or another one has that manifest.
 */
function indexWriter(
  root: string,
  value: string,
  fetched: number,
  before: SavedIndex,
  manifests: CatalogIndex['manifests'],
  client?: Client
) {
  const url = indexURL(root);
  let written: string | undefined;
  let complete = false;

  async function findIncomplete(entries: unknown[]) {
    const keys = new Set(await savedKeys(root).catch(() => []));
    const incomplete = new Set<unknown>();
    for (const listed of listedEntries(entries)) {
      const entry = readEntry(await selectRelease(root, listed, client));
      const key = entry && manifestKey(root, entry);
      const read = key && manifests.get(key);
      const hash = entry?.files[metadata];
      if (read && !(read.saved && keys.has(key))) {
        read.saved = await store(key, read.blob, hash);
      }
      const saved = read
        ? read.saved
        : !!key && keys.has(key) && (await isIntact(key, hash));
      if (!saved) {
        incomplete.add(listed);
      }
    }
    return incomplete;
  }

  // The newest catalog stays, but this window may have what it still lacks.
  async function decide(current: SavedIndex, own: boolean) {
    const latest = own ? value : current.latest;
    if (latest === undefined) {
      return;
    }
    const entries = parseSaved(latest);
    const incomplete = await findIncomplete(entries);
    const time = own ? fetched : current.fetched;
    if (!incomplete.size) {
      return { value: latest, fetched: time };
    }
    const previous = new Map(
      parseSaved(current.value).map(old => [(old as CatalogEntry)?.id, old])
    );
    const mixed = JSON.stringify(
      entries.map(listed => {
        const { id, revoked } = (listed ?? {}) as Partial<CatalogEntry>;
        const old = incomplete.has(listed) && id && previous.get(id);
        // What the server revokes counts now, whichever revision it lists.
        return old ? { ...old, revoked } : listed;
      })
    );
    return own || mixed !== current.value
      ? { value: mixed, fetched: time, latest }
      : undefined;
  }

  return async (entry?: CatalogEntry) => {
    if (complete) {
      return true;
    }
    let own = false;
    let saved: SavedIndex['value'];
    let next: Awaited<ReturnType<typeof decide>>;
    try {
      const id = await updateIndex(url, limits.index, async current => {
        const isWritten = !!written && current.id === written;
        own = !isWritten && !isNewer(current, fetched, before);
        saved = current.value;
        next = await decide(current, own);
        return next;
      });
      if (id) {
        written = id;
        saved = next?.value;
      }
    } catch (error) {
      console.warn(error);
    }
    complete = own && !!next && !next.latest && next.value === saved;
    if (complete) {
      manifests.clear();
      return true;
    }
    return !!entry && lists(parseSaved(saved), root, entry, client);
  };
}

async function isIntact(key: string, hash?: string) {
  try {
    const saved = await offline(key, limits.manifest);
    return (
      saved instanceof Blob && !!(await checked(saved, limits.manifest, hash))
    );
  } catch {
    return false;
  }
}

async function lists(
  entries: unknown[],
  root: string,
  { id, files }: CatalogEntry,
  client?: Client
) {
  const descriptor = entries
    .map(readEntry)
    .find(entry => entry?.id === id && entry.enabled !== false);
  const listed = descriptor && (await selectRelease(root, descriptor, client));
  return (
    !!listed &&
    (await catalogApproval('', listed)) ===
      (await catalogApproval('', { id, files }))
  );
}

/** The catalog of the last start. It works without the server. */
async function readSavedCatalog(root: string, client?: Client) {
  const index = await savedIndex(indexURL(root), limits.index);
  const entries = parseSaved(index.value);
  const list = new Map<string, CatalogEntry | undefined>();
  for (const value of entries) {
    const entry = readEntry(value);
    if (entry) {
      list.set(entry.id, list.has(entry.id) ? undefined : entry);
    }
  }
  return {
    list: await Promise.all(
      [...list.values()]
        .filter(entry => !!entry)
        .map(entry => selectRelease(root, entry, client))
    ),
    listing: readListing(entries),
    manifests: new Map() as CatalogIndex['manifests'],
    save: async () => true,
  };
}

async function readCatalog(root: string, errors: ErrorTexts, client?: Client) {
  const url = indexURL(root);
  const before = await savedIndex(url, limits.index);
  let fetched = 0;
  const { value, stale, saved } = await resource(url, {
    save: false,
    onResponse: () => (fetched = Date.now()),
    limit: limits.index,
    deadline: 'index',
    validate: async blob => {
      await parseIndex(blob);
    },
  }).catch(error => {
    if (error instanceof MissingCatalog) {
      return { value: 404, stale: undefined, saved: true };
    }
    throw error;
  });
  const withdrawn = value === 404 || value === 410;
  // An offline device needs no notice. A server that fails while the device
  // is online does, because its catalog may be out of date.
  const isOffline =
    stale instanceof DownloadFailed &&
    stale.unreachable &&
    !globalThis.navigator?.onLine;
  if (stale && !isOffline && !(withdrawn && stale instanceof MissingCatalog)) {
    errors.push(
      new LateText(() => {
        const reason = errorText(stale);
        return withdrawn
          ? I18n['com.affine.plugins.catalog-unavailable']({ reason })
          : I18n['com.affine.plugins.catalog-saved']({ reason });
      })
    );
  }
  const manifests: CatalogIndex['manifests'] = new Map();
  if (withdrawn) {
    if (!saved) {
      // It must stay withdrawn on the next offline start. If it cannot be
      // saved, startup still remembers that for every approved plugin.
      await updateIndex(url, limits.index, async current =>
        isNewer(current, fetched, before) ? undefined : { value, fetched }
      ).catch(console.warn);
    }
    // A web page instead of the catalog counts as saved: it withdraws nothing.
    const listing = { ...readListing([]), missing: true, fresh: !saved };
    return { list: [], listing, manifests, save: async () => true };
  }
  if (typeof value === 'number') {
    throw new Error(`Plugin catalog HTTP ${value}`);
  }
  const entries = await parseIndex(value);
  const list = await Promise.all(
    listedEntries(entries, errors).map(entry =>
      selectRelease(root, entry, client, errors)
    )
  );
  const save = saved
    ? async () => true
    : indexWriter(root, await value.text(), fetched, before, manifests, client);
  const listing = { ...readListing(entries), fresh: !stale };
  return { list, listing, manifests, save };
}

function listedEntries(entries: unknown[], errors: ErrorTexts = []) {
  const list: CatalogEntry[] = [];
  // Never pick the first or last copy of an ambiguous ID. Unrelated
  // packages can still be inspected and installed independently.
  const descriptors = new Map<string, CatalogEntry | undefined>();
  const earlier = new Set<string>();
  for (const entry of entries as CatalogEntry[]) {
    if (!identifier.safeParse(entry?.id).success) {
      errors.push('Invalid plugin catalog descriptor');
      continue;
    }
    // Only the server for apps from before SDK 1.0 wrote these.
    if (Object.hasOwn(entry, 'variants')) {
      earlier.add(entry.id);
    }
    if (descriptors.has(entry.id) || earlier.has(entry.id)) {
      descriptors.set(entry.id, undefined);
      continue;
    }
    descriptors.set(entry.id, entry);
  }
  for (const [id, entry] of descriptors) {
    if (earlier.has(id)) {
      addError(errors, new EarlierPlugin(id));
    } else if (!entry) {
      errors.push(`Expected one descriptor per plugin: ${id}`);
    } else if (entry.enabled === undefined || entry.enabled === true) {
      list.push(entry);
    } else if (entry.enabled !== false) {
      errors.push(`Invalid enabled flag for ${id}`);
    }
  }
  return list;
}

/** One sentence for all the plugins of an earlier server, not one for each. */
function addError(errors: ErrorTexts, error: unknown) {
  const text =
    error instanceof EarlierPlugin ? earlierServer : errorText(error);
  if (text !== earlierServer || !errors.includes(text)) {
    errors.push(text);
  }
}

function validateIntegrity({
  id,
  files,
  sha256: digest,
  releases,
  requiredFeatures: names,
  path: folder,
}: CatalogEntry) {
  if (names !== undefined) requiredFeatures.parse(names);
  if (
    releases !== undefined &&
    (!Array.isArray(releases) || releases.length > maxReleases)
  ) {
    throw new Error(`${id} lists more than ${maxReleases} other releases`);
  }
  if (folder !== undefined) {
    if (typeof folder !== 'string' || !folder.endsWith('/')) {
      throw new Error(`Invalid release folder of ${id}`);
    }
    path.parse(folder.slice(0, -1));
  }
  if (
    digest !== undefined &&
    (typeof digest !== 'string' || !sha256.test(digest))
  ) {
    throw new Error(`Invalid SHA-256 for ${id}/${renderer}`);
  }
  if (!files || !Object.keys(files).length) {
    throw new Error(`Missing file digests for ${id}`);
  }
  const main = Object.hasOwn(files, programFile) ? programFile : renderer;
  if (
    !files?.[metadata] ||
    !files[main] ||
    (main === programFile && Object.keys(files).length !== 2) ||
    Object.keys(files).length > limits.files ||
    (digest && digest !== files[main])
  ) {
    throw new Error(`Incomplete or conflicting integrity metadata for ${id}`);
  }
  for (const [file, hash] of Object.entries(files)) {
    path.parse(file);
    if (typeof hash !== 'string' || !sha256.test(hash)) {
      throw new Error(`Invalid SHA-256 for ${id}/${file}`);
    }
  }
}

async function catalogApproval(base: string, entry: CatalogEntry) {
  const { files } = entry;
  // The manifest hash covers the version, capabilities and dependencies.
  // An asset-only update also needs consent, even at the same version.
  const ordered = Object.keys(files)
    .sort()
    .map(file => [file, files[file]]);
  const bytes = new TextEncoder().encode(JSON.stringify([base, ordered]));
  return `sha256:${await digest(bytes)}`;
}

type ReadOptions = {
  signal?: AbortSignal;
  /** Bytes left in the package limit. */
  remaining?: number;
  /** The app waits for this file, so bound the whole request. */
  startup?: boolean;
  onProgress?: (received: number) => void;
};

// The server may no longer have these files, so only a saved copy will do.
async function readRollback(
  file: string,
  key: string,
  limit: number,
  hash: string
) {
  try {
    const blob = await offline(key, limit);
    if (blob instanceof Blob) {
      return await checked(blob, limit, hash);
    }
  } catch (error) {
    console.warn(error);
  }
  throw new DownloadFailed(`Verified rollback file unavailable: ${file}`);
}

type PackFiles = Readonly<Record<string, string>>;

// This is a namespace for package identities, not a network address. Clients
// installed from the same build must agree on the digest even when the editor
// is served over a different protocol or mounted under a different URL.
const deploymentRoot = 'affine-deployment://packages/';

async function packagedFile(
  files: PackFiles,
  file: string,
  hash: string,
  limit: number
) {
  const encoded = Object.hasOwn(files, hash) ? files[hash] : undefined;
  if (
    typeof encoded !== 'string' ||
    encoded.length > 4 * Math.ceil(limit / 3)
  ) {
    throw new Error(`Missing or oversized deployment asset: ${file}`);
  }
  const bytes = atob(encoded);
  const buffer = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) buffer[i] = bytes.charCodeAt(i);
  return checked(new Blob([buffer]), limit, hash);
}

function assetReader(
  entry: CatalogEntry,
  root: string,
  base: string,
  cached = false,
  ephemeral = false,
  packaged?: PackFiles
) {
  const folder = entry.path && new URL(entry.path, root).href;
  return async (
    file: string,
    {
      signal,
      remaining = limits.package,
      startup = false,
      onProgress,
    }: ReadOptions = {}
  ) => {
    if (!Object.hasOwn(entry.files, file)) {
      throw new Error(`Missing integrity metadata for ${entry.id}/${file}`);
    }
    const url = new URL(file, base).href;
    const hash = entry.files[file];
    const limit = Math.min(
      file === programFile ? maxProgramBytes : fileLimit(file),
      remaining
    );
    if (packaged) {
      signal?.throwIfAborted();
      const blob = await packagedFile(packaged, file, hash, limit);
      signal?.throwIfAborted();
      onProgress?.(blob.size);
      return { blob, saved: true };
    }
    const { value: blob, saved } = cached
      ? {
          value: await readRollback(file, fileKey(url, hash), limit, hash),
          saved: true,
        }
      : await resource(url, {
          from: folder && new URL(file, folder).href,
          cache: !ephemeral,
          hash,
          limit,
          signal,
          deadline: startup ? 'index' : 'asset',
          onProgress,
        });
    if (typeof blob === 'number') {
      throw new DownloadFailed(`${entry.id}/${file}: HTTP ${blob}`);
    }
    if (isHTML(blob)) {
      throw new Error(`${entry.id}/${file}: unexpected HTML`);
    }
    signal?.throwIfAborted();
    return { blob, saved };
  };
}

type ReadAsset = (file: string, options: ReadOptions) => Promise<Blob>;

function asAsset(file: string, blob: Blob) {
  return file.endsWith('.js')
    ? new Blob([blob], { type: 'text/javascript' })
    : blob;
}

/** Why a file that is read on demand cannot be had, in codes plugins know. */
function assetError(file: string, error: unknown) {
  const offline =
    (error instanceof DownloadFailed && error.unreachable) ||
    globalThis.navigator?.onLine === false;
  return new PluginError(
    offline ? 'offline' : 'unavailable',
    `${file}: ${errorText(error)}`,
    { cause: error }
  );
}

function isAsset(file: string) {
  return (
    file.startsWith('assets/') ||
    file === 'dist/worker.js' ||
    file.startsWith('dist/workers/')
  );
}

async function loadAssets(
  files: string[],
  read: ReadAsset,
  assets: Map<string, Blob>,
  signal: AbortSignal,
  size: number
) {
  const paths = files.filter(isAsset);
  const parallel = 4;
  for (let index = 0; index < paths.length; index += parallel) {
    signal.throwIfAborted();
    await Promise.all(
      paths.slice(index, index + parallel).map(async file => {
        const blob = await read(file, {
          signal,
          remaining: limits.package - size,
        });
        size += blob.size;
        if (size > limits.package) {
          throw new Error('Plugin assets too large');
        }
        signal.throwIfAborted();
        assets.set(file, asAsset(file, blob));
      })
    );
  }
  return size;
}

async function importRenderer(blob: Blob, signal: AbortSignal) {
  // Import the bytes we just verified. Importing the original URL would
  // make a second request and could run a different version.
  signal.throwIfAborted();
  const url = URL.createObjectURL(
    new Blob([blob], { type: 'text/javascript' })
  );
  try {
    return await import(/* webpackIgnore: true */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function readSource(
  entry: CatalogEntry,
  root: string,
  index?: CatalogIndex,
  /** Read from the server only, and save nothing. */
  ephemeral = false,
  packaged?: PackFiles
): Promise<Source> {
  const cached = !index && !ephemeral && !packaged;
  const saveIndex = async () =>
    !index || whileUsingFiles(() => index.save(entry));
  const id = identifier.parse(entry.id);
  validateIntegrity(entry);
  const base = new URL(`${id}/`, root).href;
  const approval = await catalogApproval(base, entry);
  const readFile = assetReader(entry, root, base, cached, ephemeral, packaged);
  const { blob: metadataBlob, saved: metadataSaved } = await readFile(
    metadata,
    { startup: true }
  );
  index?.manifests.set(manifestKey(root, entry), {
    blob: metadataBlob,
    saved: metadataSaved,
  });
  const manifestSize = metadataBlob.size;
  const written = JSON.parse(await metadataBlob.text());
  if (written?.apiVersion && !written.sdkVersion) {
    throw new EarlierPlugin(id);
  }
  const definition = manifest.parse(written);
  const main = definition.main;
  if (
    definition.id !== id ||
    !Object.hasOwn(entry.files, main) ||
    (entry.version !== undefined && entry.version !== definition.version) ||
    ((entry.released ||
      entry.releases !== undefined ||
      entry.requiredFeatures !== undefined) &&
      !describes(entry, definition))
  ) {
    throw new Error(`Catalog and manifest disagree for ${id}`);
  }
  const publisher = await checkSignature(
    definition,
    entry.files,
    entry.signature
  );
  const { settings } = definition.contributes;
  // Every language is verified and saved, so that the user can change to any
  // of them without the server.
  const locales = Object.values(definition.locales ?? {}).filter(file =>
    Object.hasOwn(entry.files, file)
  );
  const checkedFirst = new Set([
    metadata,
    settings?.$ref,
    stylesheet,
    ...locales,
  ]);
  // Packages also list files that the app never reads, such as licences.
  const names = Object.keys(entry.files).filter(
    file => checkedFirst.has(file) || isAsset(file) || file === main
  );
  const assets = new Map<string, Blob>();
  // Verified files that storage refused. Startup would download them again
  // under a much shorter time limit.
  const unsaved = new Map<string, Blob>();
  let waiting = new Set<string>();
  let confirming = false;
  // This device refused a file, so any saved copy of it is damaged.
  let saveFailed = false;
  let readFailed = false;
  let preparedSize = manifestSize;
  /** The renderer, once every file that the start needs has been read. */
  let code: Promise<Blob> | undefined;
  const read: ReadAsset = async (file, options) => {
    const held = unsaved.get(file);
    if (held) {
      return held;
    }
    const files = waiting;
    files.add(file);
    try {
      const { blob, saved } = await readFile(file, options);
      saveFailed ||= !saved;
      files.delete(file);
      return blob;
    } catch (error) {
      // Even wrong bytes say nothing about the plugin. A login page or a proxy
      // can have answered, and none of the plugin's code has run.
      readFailed = true;
      throw error;
    }
  };
  async function verifyFiles({ signal, onProgress }: DownloadOptions = {}) {
    signal?.throwIfAborted();
    // One failed file stops the others, which could take minutes.
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    let offlineReady = true;
    let files = 0;
    let bytes = 0;
    const report = () =>
      onProgress?.({ files, totalFiles: names.length, bytes });
    const verify: ReadAsset = async (file, { remaining }) => {
      let counted = 0;
      const { blob, saved } = await readFile(file, {
        signal: controller.signal,
        remaining,
        onProgress(received) {
          bytes += received - counted;
          counted = received;
          report();
        },
      });
      if (!saved) {
        offlineReady = false;
        unsaved.set(file, blob);
      }
      bytes += blob.size - counted;
      files++;
      report();
      return blob;
    };
    unsaved.clear();
    try {
      // Check the settings and stylesheet first. Retain the same bounded
      // parallelism as startup when verifying a large split package.
      let total = 0;
      for (const file of checkedFirst) {
        if (file && (file !== stylesheet || entry.files[stylesheet])) {
          const remaining = limits.package - total;
          total += (await verify(file, { remaining })).size;
        }
      }
      total = await loadAssets(
        names.filter(file => !checkedFirst.has(file)),
        verify,
        new Map(),
        controller.signal,
        total
      );
      const code = await verify(main, { remaining: limits.package - total });
      if (main === programFile) await readIsolatedProgram(definition, code);
      if (!cached) {
        const described = await rememberDescriptor(entry, base, approval);
        offlineReady = (await saveIndex()) && described && offlineReady;
      }
      controller.signal.throwIfAborted();
      saveFailed = unsaved.size > 0;
      return { offlineReady };
    } catch (error) {
      unsaved.clear();
      controller.abort(error);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** Read and verified at install, but only when the plugin asks at a start. */
  const lazy = new Set(definition.lazyAssets);
  const reading = new Map<string, Promise<Blob>>();
  async function readCode(signal: AbortSignal) {
    const size = await loadAssets(
      names.filter(file => !lazy.has(file)),
      read,
      assets,
      signal,
      preparedSize
    );
    signal.throwIfAborted();
    return read(main, { signal, remaining: limits.package - size });
  }
  /** Read once. A failure is forgotten, so that the next call tries again. */
  function fetchCode(signal: AbortSignal) {
    if (!code) {
      const job = readCode(signal);
      code = job;
      job.catch(() => {
        code = undefined;
      });
    }
    return code;
  }

  // Read with the manifest, which shows its names before any approval.
  const translations = new Translations(definition.locales, async file =>
    (await read(file, {})).text()
  );
  // Startup waits for the texts no longer than for the manifest. A slower file
  // is still read, and the host draws again when it arrives.
  let waited: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    translations.use(currentLanguage()),
    new Promise(resolve => {
      waited = setTimeout(resolve, downloadLimits.response);
    }),
  ]);
  clearTimeout(waited);

  const source: Source = {
    manifest: definition,
    translations,
    hashes: new Set([approval, ...Object.values(entry.files)]),
    enabled: false,
    installed: false,
    approval,
    base,
    publisher,
    assets,
    awaitingFiles: () => waiting.size > 0 || confirming,
    async checkOffline(signal) {
      const indexSaved = await saveIndex();
      // Storage is full. The next start downloads and saves the files again.
      if (saveFailed) {
        return false;
      }
      const keys = new Set(await savedKeys(root));
      const needed = recordKeys(root, base, approval, entry, names);
      // A file that startup could not read may be saved but damaged.
      if (!readFailed && needed.every(key => keys.has(key))) {
        return indexSaved;
      }
      try {
        source.checkApproval?.();
        return (await verifyFiles({ signal })).offlineReady;
      } finally {
        unsaved.clear();
      }
    },
    verifyFiles,
    // Until approval and dependency checks succeed only fetch the manifest.
    async prepare(signal) {
      confirming = true;
      source.checkApproval?.();
      confirming = false;
      waiting = new Set();
      readFailed = false;
      const schema = settings
        ? await read(settings.$ref, { signal })
        : undefined;
      const parsed = schema ? JSON.parse(await schema.text()) : undefined;
      const styles = entry.files[stylesheet]
        ? await read(stylesheet, { signal })
        : undefined;
      const css = await styles?.text();
      signal.throwIfAborted();
      preparedSize = manifestSize + (schema?.size ?? 0) + (styles?.size ?? 0);
      source.schema = parsed;
      source.css = css;
      signal.addEventListener(
        'abort',
        () => {
          assets.clear();
          code = undefined;
          source.schema = undefined;
          source.css = undefined;
        },
        { once: true }
      );
    },
    readAsset(file, signal) {
      let job = reading.get(file);
      if (!job) {
        job = read(file, { signal }).then(
          blob => asAsset(file, blob),
          error => {
            // Its code says so, and a later read tries again.
            waiting.delete(file);
            signal.throwIfAborted();
            throw assetError(file, error);
          }
        );
        reading.set(file, job);
        job.finally(() => reading.delete(file)).catch(() => {});
      }
      return job;
    },
    async preload(signal) {
      // Ask about the session meanwhile. load() waits for the same answer.
      source.checkImport?.().catch(() => {});
      await fetchCode(signal);
    },
    async load(signal) {
      if (main !== renderer)
        throw new PluginError(
          'unavailable',
          'An isolated package has no renderer'
        );
      const script = await fetchCode(signal);
      signal.throwIfAborted();
      unsaved.clear();
      confirming = true;
      await (source.checkImport ?? source.checkSession)?.();
      source.checkApproval?.();
      confirming = false;
      return importRenderer(script, signal);
    },
  };
  if (main === programFile && !ephemeral) {
    source.isolatedBytes = async signal => {
      const program = await fetchCode(signal);
      signal.throwIfAborted();
      unsaved.clear();
      confirming = true;
      await (source.checkImport ?? source.checkSession)?.();
      source.checkApproval?.();
      confirming = false;
      return { manifest: metadataBlob, program };
    };
  }
  if (ephemeral || packaged) {
    delete source.verifyFiles;
    delete source.checkOffline;
  } else if (!cached) {
    await rememberDescriptor(entry, base, approval);
  }
  return source;
}

/** What a release says about itself must be true, as hosts choose by it. */
function describes(
  { sdkVersion, engines, platforms, requiredFeatures }: CatalogEntry,
  manifest: Manifest
) {
  return (
    (sdkVersion === undefined || sdkVersion === manifest.sdkVersion) &&
    [...(requiredFeatures ?? [])].sort().join() ===
      [...(manifest.requiredFeatures ?? [])].sort().join() &&
    (engines === undefined || engines.affine === manifest.engines?.affine) &&
    (platforms === undefined ||
      [...platforms].sort().join() === [...manifest.platforms].sort().join())
  );
}

export function descriptorKey(base: string, approval: string) {
  return `${base}#${approval}`;
}

function recordKeys(
  root: string,
  base: string,
  approval: string,
  { files }: CatalogEntry,
  names = Object.keys(files)
) {
  return [
    indexURL(root),
    descriptorKey(base, approval),
    ...names.map(file => fileKey(new URL(file, base).href, files[file])),
  ];
}

async function rememberDescriptor(
  entry: CatalogEntry,
  base: string,
  approval: string
) {
  const { id, files, signature } = entry;
  const bytes = new Blob([JSON.stringify({ id, files, signature })]);
  return (
    bytes.size <= limits.index &&
    (await store(descriptorKey(base, approval), bytes))
  );
}

/** Revisions that some account on this device selected or can return to. */
export type SavedReferences = {
  roots: Set<string>;
  approvals: Set<string>;
  /** Base URLs of plugins that some account removed. */
  removed: Set<string>;
  /** Revisions whose installation began after the removal. */
  unfinished: Set<string>;
};

/**
 * Delete saved files that belong to neither the current catalog of a root in
 * use nor an approved revision. Of a removed plugin that a catalog still lists,
 * only the manifest is kept, because an offline start reads it to show the
 * plugin. Pass a plugin's base URL to clean up only that plugin.
 */
export function pruneFiles(
  { roots, approvals, removed, unfinished }: SavedReferences,
  only = ''
): Promise<void> {
  return prune(only, async keys => {
    const keep = new Set<string>();
    const retain = (
      root: string,
      base: string,
      entry: CatalogEntry,
      approval: string
    ) => {
      for (const key of recordKeys(root, base, approval, entry)) {
        keep.add(key);
      }
    };
    for (const root of roots) {
      const url = indexURL(root);
      keep.add(url);
      const index = await savedIndex(url, limits.index);
      if (index.unreadable) {
        // Until the next catalog replaces it, any file here may be in use.
        for (const key of keys) {
          if (key.startsWith(root)) {
            keep.add(key);
          }
        }
        continue;
      }
      const entries = [...parseSaved(index.value), ...parseSaved(index.latest)];
      const releases = entries.flatMap(value => {
        const entry = readEntry(value);
        const others = Array.isArray(entry?.releases) ? entry.releases : [];
        return entry
          ? [entry, ...others.flatMap(r => releaseEntry(entry, r) ?? [])]
          : [];
      });
      for (const entry of releases) {
        const base = new URL(`${entry.id}/`, root).href;
        if (only && base !== only) {
          continue;
        }
        const approval = await catalogApproval(base, entry);
        if (
          approvals.has(approval) ||
          unfinished.has(approval) ||
          !removed.has(base)
        ) {
          retain(root, base, entry, approval);
        } else {
          keep.add(manifestKey(root, entry));
        }
      }
    }
    for (const key of keys) {
      const [base, approval] = key.split('#');
      if (approvals.has(approval)) {
        // A record that cannot be read must not stop the cleanup.
        const saved = await offline(key, limits.index).catch(() => undefined);
        if (!(saved instanceof Blob)) {
          continue;
        }
        const root = new URL('..', base).href;
        const text = await saved.text().catch(() => undefined);
        if (text === undefined) {
          // WebKit reads no blob while the user leaves the page, but it still
          // deletes. Any file of this plugin may be in use.
          keep.add(indexURL(root));
          for (const other of keys) {
            if (other.startsWith(base)) {
              keep.add(other);
            }
          }
          continue;
        }
        const entry = readEntry(parseJSON(text));
        if (entry) {
          retain(root, base, entry, approval);
        }
      }
    }
    return keep;
  });
}

function readEntry(value: unknown): CatalogEntry | undefined {
  const entry = value as CatalogEntry;
  try {
    identifier.parse(entry?.id);
    validateIntegrity(entry);
    return entry;
  } catch {
    // A damaged record cannot be loaded, so it protects nothing.
    return;
  }
}

async function savedDescriptor(root: string, id: string, approval: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(approval)) {
    return;
  }
  const base = new URL(`${id}/`, root).href;
  const blob = await offline(descriptorKey(base, approval), limits.index);
  const entry: CatalogEntry | undefined =
    blob instanceof Blob && blob.size <= limits.index
      ? JSON.parse(await blob.text())
      : undefined;
  if (
    !entry ||
    entry.id !== id ||
    (await catalogApproval(base, entry)) !== approval
  ) {
    return;
  }
  return entry;
}

export async function cachedSource(root: string, id: string, approval: string) {
  const entry = await savedDescriptor(root, id, approval);
  return entry && readSource(entry, root);
}

/**
 * What an approved version from before SDK 1.0 was and could do. It cannot run
 * here. This only tells the user what the version that replaces it changes.
 */
export async function earlierManifest(
  root: string,
  id: string,
  approval: string
): Promise<Manifest | undefined> {
  const entry = await savedDescriptor(root, id, approval);
  if (!entry) {
    return;
  }
  const base = new URL(`${id}/`, root).href;
  const { blob } = await assetReader(entry, root, base, true)(metadata);
  const { apiVersion, ...written } = JSON.parse(await blob.text());
  if (!apiVersion) {
    return;
  }
  const known = { ...written, contributes: {}, sdkVersion: '0.0.0' };
  return { ...manifest.parse(known), sdkVersion: beforeSdk };
}

/**
 * The server's index now, without saving it. Undefined if there is none. A web
 * page instead of it is a fault here, as it is for a start with a saved catalog.
 */
async function readServerIndex(root: string) {
  const { value } = await resource(indexURL(root), {
    cache: false,
    limit: limits.index,
    deadline: 'index',
    validate: async blob => {
      await parseIndex(blob);
    },
  });
  if (value === 404 || value === 410) {
    return undefined;
  }
  if (typeof value === 'number') {
    throw new DownloadFailed(`HTTP ${value}`);
  }
  return parseIndex(value);
}

/** The IDs that a developer mode server lists now. Nothing is saved. */
export async function developmentListing(root: string) {
  const entries = await readServerIndex(root);
  return listedEntries(entries ?? []).map(({ id }) => id);
}

/**
 * One plugin of a catalog that is read anew each time and never saved, for
 * developer mode. The caller decides which addresses that may be.
 */
export async function developmentSource(root: string, id: string) {
  const entries = await readServerIndex(root);
  const entry = readEntry(
    listedEntries(entries ?? []).find(listed => listed.id === id)
  );
  if (!entry) {
    throw new Error(`${root} does not list ${id}`);
  }
  return readSource(entry, root, undefined, true);
}

export type ListedRevision = {
  approval: string;
  version?: string;
  /** The index says already that this client cannot run it. */
  unusable?: boolean;
};

/**
 * Which revisions the server lists now. This reads only the index: no manifest,
 * no code, and nothing is saved.
 */
export async function listedRevisions(root: string, client?: Client) {
  const entries = await readServerIndex(root);
  const revisions = new Map<string, ListedRevision>();
  for (const listed of listedEntries(entries ?? [])) {
    const entry = readEntry(await selectRelease(root, listed, client));
    if (entry) {
      const base = new URL(`${entry.id}/`, root).href;
      revisions.set(entry.id, {
        approval: await catalogApproval(base, entry),
        version: typeof entry.version === 'string' ? entry.version : undefined,
        unusable: !!client && !!releaseIssue(entry, client),
      });
    }
  }
  return { ...readListing(entries ?? []), revisions };
}

/**
 * What the server lists for these plugins now, without saving its catalog. The
 * value is undefined if a listed revision cannot be read.
 */
export async function listedSources(
  root: string,
  ids: Set<string>,
  client?: Client
) {
  const sources = new Map<string, Source | undefined>();
  const entries = await readServerIndex(root);
  if (!entries) {
    return sources;
  }
  const list = await Promise.all(
    listedEntries(entries)
      .filter(({ id }) => ids.has(id))
      .map(entry => selectRelease(root, entry, client))
  );
  const index = {
    list,
    listing: readListing([]),
    manifests: new Map(),
    save: async () => true,
  };
  await Promise.all(
    list.map(async entry => {
      const source = await readSource(entry, root, index).catch(error => {
        console.warn(error);
        return undefined;
      });
      sources.set(entry.id, source);
    })
  );
  return sources;
}

type Discovery = {
  /** Which release of each plugin to take. */
  client?: Client;
  /** Read the saved catalog and do not ask the server for its current one. */
  saved?: boolean;
  /** The installed revision of a plugin whose listed one cannot be read. */
  installed?: (id: string) => Promise<Source | undefined>;
  /** Called once with what the catalog says, before any manifest is read. */
  onListing?: (listing: Listing) => void;
};

export type Listing = {
  /**
   * Every plugin that the catalog mentions and has not switched off, even if
   * its entry cannot be used. Empty if the server has no catalog.
   */
  ids: ReadonlySet<string>;
  /** What the server revoked, by plugin. */
  revoked: ReadonlyMap<string, readonly string[]>;
  /** The server has just answered with this. */
  fresh?: boolean;
  /** The server has no catalog at all, now or when it last answered. */
  missing?: boolean;
};

function readListing(entries: unknown[]): Listing {
  const ids = new Set<string>();
  const revoked = new Map<string, string[]>();
  for (const value of entries as (Partial<CatalogEntry> | null)[]) {
    if (!value || typeof value.id !== 'string') {
      continue;
    }
    if (value.enabled !== false) {
      ids.add(value.id);
    }
    if (Array.isArray(value.revoked)) {
      revoked.set(value.id, [
        ...(revoked.get(value.id) ?? []),
        ...value.revoked.filter(item => typeof item === 'string'),
      ]);
    }
  }
  return { ids, revoked };
}

/** Discover only packages embedded by this build. No saved descriptor, cached
 * renderer, user approval or network fallback is authoritative for these files. */
export async function discoverDeployment(
  pack: unknown,
  client: Client,
  errors: ErrorTexts
) {
  const { entries, files } = (pack ?? {}) as {
    entries?: unknown[];
    files?: PackFiles;
  };
  if (
    !Array.isArray(entries) ||
    entries.length > limits.plugins ||
    !files ||
    typeof files !== 'object' ||
    Array.isArray(files)
  ) {
    throw new Error('Invalid deployment catalog');
  }
  const load = async (head: CatalogEntry) => {
    const entry = await chooseRelease(deploymentRoot, head, client, errors);
    const source = await readSource(
      entry,
      deploymentRoot,
      undefined,
      false,
      files
    );
    if (head.revoked?.some(digest => source.hashes?.has(digest))) {
      throw new Error(`Revoked deployment package: ${entry.id}`);
    }
    const reason = hostIssue(
      source.manifest as Manifest,
      client.platform,
      client.version,
      client.featureOverrides
    );
    if (reason) return;
    source.enabled = true;
    source.installed = true;
    source.deployment = true;
    source.savedApproval = source.approval;
    return source;
  };
  const results = await Promise.allSettled(
    listedEntries(entries, errors).map(load)
  );
  const sources: Source[] = [];
  for (const result of results) {
    if (result.status === 'rejected') addError(errors, result.reason);
    else if (result.value) sources.push(result.value);
  }
  return sources;
}

export async function discover(
  root: string,
  errors: ErrorTexts,
  { client, saved, installed, onListing }: Discovery = {}
) {
  const url = new URL(root);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid HTTPS catalog');
  }
  const index = saved
    ? await readSavedCatalog(root, client)
    : await readCatalog(root, errors, client);
  onListing?.(index.listing);
  const results = await Promise.allSettled(
    index.list.map(entry => readSource(entry, root, index))
  );
  await unlessCleaningFiles(index.save).catch(console.warn);
  const sources: Source[] = [];
  for (const [position, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      sources.push(result.value);
      continue;
    }
    addError(errors, result.reason);
    // The catalog still lists the plugin, so it was not withdrawn. What the
    // user approved keeps running until the new revision can be offered.
    const source = await installed?.(index.list[position].id).catch(error => {
      console.warn(error);
      return undefined;
    });
    if (source) {
      sources.push(source);
    }
  }
  return sources;
}
