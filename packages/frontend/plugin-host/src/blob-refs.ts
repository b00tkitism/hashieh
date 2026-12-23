import * as Y from 'yjs';

// Which files plugins still need. AFFiNE itself only knows the files of image
// and attachment blocks, so three other places read these maps, also when the
// plugin or every plugin is off: the Unused blobs screen (unused-blobs.ts in
// core), the sync server (plugin_blob_refs.rs) and ZIP archives (snapshot.ts).
// Change the format in all of them.
//
// Keys are `<plugin id>:<blob key>`, so plugins hold a shared file separately
// and concurrent changes merge. `$` cannot occur in a plugin ID. The roots of a
// block follow it through copies, Undo and page history like its records do.
// They count only while the block exists: Undo of an insertion, and clients
// without the plugin host, remove a block and leave its references.
export const blockRefs = 'ext:$blobs';
const workspaceRefs = 'plugin:$blobs';

/** Known details of a file. A plugin can hold a file it has not downloaded. */
export type BlobInfo = { size?: number; mime?: string };

const exists = (doc: Y.Doc, block: string) => doc.getMap('blocks').has(block);

const rootName = (block?: string) =>
  block === undefined ? workspaceRefs : `${blockRefs}:${block}`;

export const validKey = (key: unknown): key is string =>
  typeof key === 'string' && key.length > 0 && key.length <= 1024;

function info(value: unknown): BlobInfo {
  // Other peers and imported archives write these values.
  const { size, mime } = (value ?? {}) as Record<string, unknown>;
  return {
    ...(typeof size === 'number' && size >= 0 ? { size } : {}),
    ...(typeof mime === 'string' ? { mime } : {}),
  };
}

/** What a plugin's hold says about the file, or undefined without a hold. */
export function heldInfo(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  const root = rootName(block);
  const name = `${plugin}:${key}`;
  // Reading a root that does not exist would create it.
  return doc.share.has(root) && doc.getMap(root).has(name)
    ? info(doc.getMap(root).get(name))
    : undefined;
}

/**
 * Hold a file for a block, or for the workspace when `doc` is its root. This
 * writes even if the hold exists: another device can be releasing it at the
 * same time, and only a new entry outlives that.
 */
export function retainBlob(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string,
  details: BlobInfo = {}
) {
  const refs = doc.getMap(rootName(block));
  const name = `${plugin}:${key}`;
  refs.set(name, { ...info(refs.get(name)), ...details });
}

/**
 * Add details to a hold in a transaction that no Undo history records. An Undo
 * step that made the hold must still release it. Yjs therefore learns that the
 * new entry continues the old one, as it does for an entry that Redo restores.
 */
export function describeHold(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string,
  details: BlobInfo
) {
  const entry = () =>
    doc.getMap(rootName(block))._map.get(`${plugin}:${key}`) ?? null;
  const old = entry();
  retainBlob(doc, block, plugin, key, details);
  if (old) {
    old.redone = entry()?.id ?? null;
  }
}

/**
 * Whether a transaction changed a root only by holding files again. That is no
 * news for plugins: one that stores a preview for every change would otherwise
 * answer itself forever.
 */
export function onlyRenewed(
  name: string,
  root: object,
  transaction: Y.Transaction
) {
  const map = root as Y.Map<unknown>;
  const keys = transaction.changed.get(map as never) as Set<string> | undefined;
  return (
    !!keys &&
    name.startsWith(blockRefs + ':') &&
    [...new Y.YMapEvent(map, transaction, keys).keys.values()].every(
      ({ action }) => action === 'update'
    )
  );
}

export function releaseBlob(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  if (heldInfo(doc, block, plugin, key)) {
    doc.getMap(rootName(block)).delete(`${plugin}:${key}`);
  }
}

/** The files that `plugin` holds in a document or in the workspace root. */
export function* heldBlobs(doc: Y.Doc, plugin: string) {
  for (const root of doc.share.keys()) {
    const block = root.startsWith(blockRefs + ':')
      ? root.slice(blockRefs.length + 1)
      : undefined;
    if (block === undefined ? root !== workspaceRefs : !exists(doc, block)) {
      continue;
    }
    for (const [name, value] of doc.getMap(root)) {
      if (name.startsWith(plugin + ':')) {
        yield { key: name.slice(plugin.length + 1), block, ...info(value) };
      }
    }
  }
}

/** Whether an encoded update can hold references, without decoding it. */
export function mayHoldBlobs(update: Uint8Array) {
  // Yjs stores root names as plain UTF-8.
  return new TextDecoder('latin1').decode(update).includes(blockRefs);
}

/** Every plugin's references for one block, as a snapshot carries them. */
export function readBlockRefs(doc: Y.Doc, block: string) {
  const root = rootName(block);
  return doc.share.has(root) ? readRefs(doc.getMap(root).entries()) : [];
}

export const readWorkspaceRefs = (root: Y.Doc) =>
  root.share.has(workspaceRefs)
    ? readRefs(root.getMap(workspaceRefs).entries())
    : [];

/** Check references from another peer or an archive. */
export function readRefs(entries: Iterable<[string, unknown]>) {
  const refs = [];
  for (const [name, value] of entries) {
    const split = name.indexOf(':');
    const plugin = name.slice(0, split);
    const key = name.slice(split + 1);
    if (split > 0 && validKey(key)) {
      refs.push({ plugin, key, info: info(value) });
    }
  }
  return refs;
}

function visit(value: unknown, found: (text: string) => void) {
  if (typeof value === 'string') {
    found(value);
  } else if (value instanceof Y.Map) {
    for (const [key, item] of value) {
      found(key);
      visit(item, found);
    }
  } else if (value instanceof Y.Array || Array.isArray(value)) {
    value.forEach((item: unknown) => visit(item, found));
  } else if (value && Object.getPrototypeOf(value) === Object.prototype) {
    for (const [key, item] of Object.entries(value)) {
      found(key);
      visit(item, found);
    }
  }
}

/**
 * The blobs among `known` that plugins need according to a document or the
 * workspace root. Besides references, this counts every plugin value and every
 * property of a plugin block that is exactly a blob key: older plugins, and
 * plugins that forget to hold their files, must not lose them.
 */
export function pluginBlobKeys(doc: Y.Doc, known: ReadonlySet<string>) {
  const used = new Set<string>();
  const found = (text: string) => {
    if (known.has(text)) {
      used.add(text);
    }
  };
  for (const root of doc.share.keys()) {
    if (root === workspaceRefs || root.startsWith(blockRefs + ':')) {
      if (
        root === workspaceRefs ||
        exists(doc, root.slice(blockRefs.length + 1))
      ) {
        for (const { key } of readRefs(doc.getMap(root).entries())) {
          found(key);
        }
      }
    } else if (
      root.startsWith('ext:') ||
      root.startsWith('plugin:') ||
      root === 'plugin-settings'
    ) {
      visit(doc.getMap(root), found);
    }
  }
  for (const block of doc.getMap('blocks').values()) {
    const flavour = block instanceof Y.Map && block.get('sys:flavour');
    if (typeof flavour === 'string' && !flavour.startsWith('affine:')) {
      visit(block, found);
    }
  }
  return used;
}
