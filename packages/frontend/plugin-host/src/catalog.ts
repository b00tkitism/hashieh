import { resolveAPI } from './api-version';
import { fileLimit, limits } from './limits';
import { identifier, manifest, path } from './manifest';
import type { Source } from './plugin';
import { digest, offline, resource, saveBlob } from './resource';

type CatalogEntry = {
  id: string;
  version?: string;
  sha256?: string;
  files: Record<string, string>;
};

const renderer = 'dist/renderer.js';
const metadata = 'affine-plugin.json';
const stylesheet = 'dist/style.css';
const sha256 = /^[\da-f]{64}$/;

function isHTML(blob: Blob) {
  return blob.type.includes('text/html');
}

async function readCatalog(root: string, cached = false) {
  const url = new URL('index.json', root).href;
  const index = cached
    ? await offline(url, limits.index)
    : await resource(url, true, { limit: limits.index });
  if (!index) {
    return [];
  }
  // Servers without a catalog may serve the SPA shell for missing paths.
  if (index === 404 || index === 410) {
    return [];
  }
  if (typeof index === 'number') {
    throw new Error(`Plugin catalog HTTP ${index}`);
  }
  if (index.size > limits.index || isHTML(index)) {
    return [];
  }
  const json = JSON.parse(await index.text());
  const entries = Array.isArray(json) ? json : json?.plugins;
  if (!Array.isArray(entries)) {
    throw new Error('Expected plugin array');
  }
  if (entries.length > limits.plugins) {
    throw new Error('Plugin catalog too large');
  }
  const list: CatalogEntry[] = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      list.push({ id: entry, files: {} });
    } else if (entry && entry.enabled !== false) {
      // Older hosts consume the base descriptor. An alternative never
      // changes the plugin ID, origin, or the approval/fingerprint protocol.
      const variant =
        Array.isArray(entry.variants) &&
        entry.variants.find(
          (
            candidate: CatalogEntry & { apiVersion?: string; enabled?: boolean }
          ) =>
            candidate?.id === entry.id &&
            candidate.enabled !== false &&
            typeof candidate.apiVersion === 'string' &&
            resolveAPI(candidate.apiVersion)
        );
      list.push(variant || entry);
    }
  }
  return list;
}

function validateIntegrity({ id, files, sha256: digest }: CatalogEntry) {
  if (
    digest !== undefined &&
    (typeof digest !== 'string' || !sha256.test(digest))
  ) {
    throw new Error(`Invalid SHA-256 for ${id}/${renderer}`);
  }
  if (!files || !Object.keys(files).length) {
    throw new Error(`Missing file digests for ${id}`);
  }
  if (
    !files?.[metadata] ||
    !files[renderer] ||
    Object.keys(files).length > limits.files ||
    (digest && digest !== files[renderer])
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

function assetReader(entry: CatalogEntry, base: string, cached = false) {
  return async (
    file: string,
    signal?: AbortSignal,
    remaining: number = limits.package
  ) => {
    if (!Object.hasOwn(entry.files, file)) {
      throw new Error(`Missing integrity metadata for ${entry.id}/${file}`);
    }
    const url = new URL(file, base).href;
    const hash = entry.files[file];
    const limit = Math.min(fileLimit(file), remaining);
    const blob = cached
      ? await offline(`${url}#sha256=${hash}`, limit)
      : await resource(url, true, { hash, limit, signal });
    if (
      !blob ||
      (cached &&
        blob instanceof Blob &&
        (blob.size > limit ||
          (await digest(await blob.arrayBuffer())) !== hash))
    ) {
      throw new Error(`Verified rollback file unavailable: ${file}`);
    }
    if (typeof blob === 'number') {
      throw new Error(`${entry.id}/${file}: HTTP ${blob}`);
    }
    if (isHTML(blob)) {
      throw new Error(`${entry.id}/${file}: unexpected HTML`);
    }
    signal?.throwIfAborted();
    return blob;
  };
}

type ReadAsset = ReturnType<typeof assetReader>;

async function loadAssets(
  files: string[],
  read: ReadAsset,
  assets: Map<string, Blob>,
  signal: AbortSignal,
  size: number
) {
  const paths = files.filter(
    file => file.startsWith('assets/') || file === 'dist/worker.js'
  );
  const parallel = 4;
  for (let index = 0; index < paths.length; index += parallel) {
    signal.throwIfAborted();
    await Promise.all(
      paths.slice(index, index + parallel).map(async file => {
        const blob = await read(file, signal, limits.package - size);
        size += blob.size;
        if (size > limits.package) {
          throw new Error('Plugin assets too large');
        }
        signal.throwIfAborted();
        const asset = file.endsWith('.js')
          ? new Blob([blob], { type: 'text/javascript' })
          : blob;
        assets.set(file, asset);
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
  cached = false
): Promise<Source> {
  const id = identifier.parse(entry.id);
  validateIntegrity(entry);
  const base = new URL(`${id}/`, root).href;
  const approval = await catalogApproval(base, entry);
  const read = assetReader(entry, base, cached);
  const metadataBlob = await read(metadata);
  const manifestSize = metadataBlob.size;
  const definition = manifest.parse(JSON.parse(await metadataBlob.text()));
  if (
    definition.id !== id ||
    (entry.version !== undefined && entry.version !== definition.version)
  ) {
    throw new Error(`Catalog and manifest disagree for ${id}`);
  }
  const { settings } = definition.contributes;
  const assets = new Map<string, Blob>();
  let preparedSize = manifestSize;
  const source: Source = {
    manifest: definition,
    enabled: false,
    installed: false,
    approval,
    base,
    assets,
    async verifyFiles() {
      let total = manifestSize;
      // Check the settings and stylesheet first. Retain the same bounded
      // parallelism as startup when verifying a large split package.
      if (settings) {
        total += (await read(settings.$ref, undefined, limits.package - total))
          .size;
      }
      if (entry.files[stylesheet]) {
        total += (await read(stylesheet, undefined, limits.package - total))
          .size;
      }
      total = await loadAssets(
        Object.keys(entry.files),
        read,
        new Map(),
        new AbortController().signal,
        total
      );
      await read(renderer, undefined, limits.package - total);
    },
    // Until approval and dependency checks succeed only fetch the manifest.
    async prepare(signal) {
      source.checkApproval?.();
      const schema = settings ? await read(settings.$ref, signal) : undefined;
      const parsed = schema ? JSON.parse(await schema.text()) : undefined;
      const styles = entry.files[stylesheet]
        ? await read(stylesheet, signal)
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
          source.schema = undefined;
          source.css = undefined;
        },
        { once: true }
      );
    },
    async load(signal) {
      const size = await loadAssets(
        Object.keys(entry.files),
        read,
        assets,
        signal,
        preparedSize
      );
      signal.throwIfAborted();
      const script = await read(renderer, signal, limits.package - size);
      await source.checkSession?.();
      source.checkApproval?.();
      return importRenderer(script, signal);
    },
  };
  if (!cached) {
    await rememberDescriptor(entry, base, approval).catch(console.warn);
  }
  return source;
}

async function rememberDescriptor(
  entry: CatalogEntry,
  base: string,
  approval: string
) {
  const bytes = new Blob([
    JSON.stringify({ id: entry.id, files: entry.files }),
  ]);
  if (bytes.size <= limits.index) {
    await saveBlob(`${base}#${approval}`, bytes);
  }
}

// A V9 installation may only have the cached index. Capture it before
// refreshing, then validate any candidate against the actual saved approval.
export function previousCatalog(root: string) {
  return readCatalog(root, true).catch(() => []);
}

export async function cachedSource(
  root: string,
  id: string,
  approval: string,
  older: CatalogEntry[]
) {
  if (!/^sha256:[a-f0-9]{64}$/.test(approval)) {
    return;
  }
  const base = new URL(`${id}/`, root).href;
  const blob = await offline(`${base}#${approval}`, limits.index);
  const entry: CatalogEntry | undefined =
    blob instanceof Blob && blob.size <= limits.index
      ? JSON.parse(await blob.text())
      : older.find(e => e.id === id);
  if (
    !entry ||
    entry.id !== id ||
    (await catalogApproval(base, entry)) !== approval
  ) {
    return;
  }
  const source = await readSource(entry, root, true);
  if (!blob) {
    await rememberDescriptor(entry, base, approval);
  }
  return source;
}

export async function discover(root: string, errors: string[]) {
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
  const entries = await readCatalog(root);
  const results = await Promise.allSettled(
    entries.map(entry => readSource(entry, root))
  );
  const sources: Source[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') {
      sources.push(result.value);
    } else {
      errors.push(String(result.reason));
    }
  }
  return sources;
}
