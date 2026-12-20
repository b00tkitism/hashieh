import { desktop, nodeBridge, nodePorts } from './desktop-bridge';
import { fileLimit, limits } from './limits';
import { identifier, manifest, path, type Platform } from './manifest';
import type { Source } from './plugin';
import { digest, resource } from './resource';

type CatalogEntry = {
  id: string;
  version?: string;
  bundled?: boolean;
  enabled?: boolean;
  manifest?: unknown;
  sha256?: string;
  files?: Record<string, string>;
};

const renderer = 'dist/renderer.js';
const metadata = 'affine-plugin.json';
const stylesheet = 'dist/style.css';
const sha256 = /^[\da-f]{64}$/;

function isHTML(blob: Blob) {
  return blob.type.includes('text/html');
}

async function readCatalog(root: string, cache: boolean) {
  const index = await resource(new URL('index.json', root).href, cache, {
    limit: limits.index,
  });
  // Servers without a catalog may serve the SPA shell for missing paths.
  if (index === 404 || index === 410) {
    return [];
  }
  if (typeof index === 'number') {
    throw new Error(`Plugin catalog HTTP ${index}`);
  }
  if (isHTML(index)) {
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
      list.push({ id: entry });
    } else if (entry && entry.enabled !== false) {
      list.push(entry);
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
  if (files === undefined) {
    return;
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
  const { files, id } = entry;
  if (!files) {
    throw new Error(`Missing file digests for ${id}`);
  }
  // The manifest hash covers the version, capabilities and dependencies.
  // An asset-only update also needs consent, even at the same version.
  const ordered = Object.keys(files)
    .sort()
    .map(file => [file, files[file]]);
  const bytes = new TextEncoder().encode(JSON.stringify([base, ordered]));
  return `sha256:${await digest(bytes)}`;
}

function assetReader(entry: CatalogEntry, base: string, cache: boolean) {
  return async (
    file: string,
    signal?: AbortSignal,
    remaining: number = limits.package
  ) => {
    if (entry.files && !Object.hasOwn(entry.files, file)) {
      throw new Error(`Missing integrity metadata for ${entry.id}/${file}`);
    }
    const hash =
      entry.files?.[file] ?? (file === renderer ? entry.sha256 : undefined);
    const blob = await resource(new URL(file, base).href, cache, {
      hash,
      limit: Math.min(fileLimit(file), remaining),
      signal,
    });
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

async function readStyles(
  files: CatalogEntry['files'],
  read: ReadAsset,
  signal: AbortSignal
) {
  if (files) {
    // A listed stylesheet has to pass the same checks as the renderer.
    return files[stylesheet] ? read(stylesheet, signal) : undefined;
  }
  // Folder installs and legacy catalogs have no file list. CSS is optional.
  return read(stylesheet, signal).catch(() => undefined);
}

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
  cache: boolean,
  installed: boolean,
  requireApproval: boolean
): Promise<Source> {
  const id = identifier.parse(entry.id);
  validateIntegrity(entry);
  const base = installed
    ? `affine-plugin://${id}/`
    : new URL(`${id}/`, root).href;
  const approval = requireApproval
    ? await catalogApproval(base, entry)
    : undefined;
  const read = assetReader(entry, base, cache);
  const metadataBlob = installed ? undefined : await read(metadata);
  const manifestSize = metadataBlob?.size ?? 0;
  const definition = manifest.parse(
    metadataBlob ? JSON.parse(await metadataBlob.text()) : entry.manifest
  );
  if (
    definition.id !== id ||
    (entry.version !== undefined && entry.version !== definition.version)
  ) {
    throw new Error(`Catalog and manifest disagree for ${id}`);
  }
  const { settings } = definition.contributes;
  const assets = entry.files ? new Map<string, Blob>() : undefined;
  let preparedSize = manifestSize;
  const source: Source = {
    manifest: definition,
    approval,
    base,
    assets,
    // Until approval and dependency checks succeed only fetch the manifest.
    async prepare(signal) {
      const schema = settings ? await read(settings.$ref, signal) : undefined;
      const parsed = schema ? JSON.parse(await schema.text()) : undefined;
      const styles = await readStyles(entry.files, read, signal);
      const css = await styles?.text();
      signal.throwIfAborted();
      preparedSize = manifestSize + (schema?.size ?? 0) + (styles?.size ?? 0);
      source.schema = parsed;
      source.css = css;
      signal.addEventListener(
        'abort',
        () => {
          assets?.clear();
          source.schema = undefined;
          source.css = undefined;
        },
        { once: true }
      );
    },
    async load(signal) {
      let size = preparedSize;
      if (assets && entry.files) {
        size = await loadAssets(
          Object.keys(entry.files),
          read,
          assets,
          signal,
          size
        );
      }
      signal.throwIfAborted();
      if (cache || entry.sha256 || entry.files) {
        const script = await read(renderer, signal, limits.package - size);
        return importRenderer(script, signal);
      }
      const url = new URL(renderer, base);
      url.searchParams.set('v', definition.version);
      return import(/* webpackIgnore: true */ url.href);
    },
  };
  return source;
}

export async function discover(
  platform: Platform,
  root: string,
  errors: string[],
  {
    remote = false,
    development = false,
    existing,
  }: { remote?: boolean; development?: boolean; existing?: Set<string> } = {}
) {
  // Only installations enumerated by the preload can have native grants.
  const installed = platform === 'desktop' && !remote;
  const api = installed ? desktop() : undefined;
  if (installed && !api) {
    return [];
  }
  const bundled = !remote && (platform === 'android' || platform === 'ios');
  const requireApproval = remote || (!api && !bundled && !development);
  const entries = api ? await api.list() : await readCatalog(root, remote);
  // A full catalog can include plugins already installed or bundled locally.
  // Preserve the primary source even when it is disabled.
  const candidates = entries.filter(entry => !existing?.has(entry.id));
  const results = await Promise.allSettled(
    candidates.map(async entry => {
      const source = await readSource(
        entry,
        root,
        remote,
        !!api,
        requireApproval
      );
      source.bundled = api ? entry.bundled : bundled;
      if (api) {
        source.enabled = entry.enabled;
        if ('node' in entry && entry.node) {
          nodePorts.set(source, nodeBridge(entry.node));
        }
      }
      return source;
    })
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
