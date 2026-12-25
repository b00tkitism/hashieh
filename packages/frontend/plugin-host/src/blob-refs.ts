import * as Y from 'yjs';

// Which files plugins still need. AFFiNE itself only knows the files of image
// and attachment blocks, so three other places read these maps, also when the
// plugin or every plugin is off: the Unused blobs screen (unused-blobs.ts in
// core), the sync server (plugin_blob_refs.rs) and ZIP archives (snapshot.ts).
// Change the format in all of them. The cases in test/blob-cases.mjs hold for
// the first two.
//
// Keys are `<plugin id>$<entry>:<blob key>`. A plugin holds a file for a block
// while at least one entry exists, and releasing it deletes every entry that
// this device knows. `$` cannot occur in a plugin ID. Entries start with the
// Yjs client that made them, and no other client writes them again: Yjs keeps
// only one of two concurrent values, so with a shared entry, Undo or a release
// on one device could end the hold of another. There are two kinds:
// - `<client>`, a hold that only a release ends.
// - `<client>.<name>`, a hold that belongs to an Undo step. Undo of that step
//   deletes this entry and no other.
// If Undo brings back what another client wrote, that gets a name of its own,
// `<client>-<clock>` or `<client>.<clock>`, see `ownRestoredHolds`.
// Archives, and documents from before this rule, have no `$<entry>`.
//
// The roots of a block follow it through copies, Undo and page history like its
// records do. They count only while the block exists: Undo of an insertion, and
// clients without the plugin host, remove a block and leave its references.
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

function parse(name: string) {
  const split = name.indexOf(':');
  const [plugin, entry = ''] = name.slice(0, split).split('$');
  const key = name.slice(split + 1);
  const [writer, step] = entry.split('.');
  const [client] = writer.split('-');
  return split > 0 && plugin && validKey(key)
    ? { name, plugin, key, client, step: step !== undefined }
    : undefined;
}

/** The plugin that an entry belongs to. */
export const refOwner = (name: string) => parse(name)?.plugin;

/** Every entry with which a plugin holds a file in one place. */
function entriesOf(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  const root = rootName(block);
  // Reading a root that does not exist would create it.
  if (!doc.share.has(root)) {
    return [];
  }
  const entries = [];
  for (const name of doc.getMap(root).keys()) {
    // A workspace can hold thousands of files.
    if (name.startsWith(plugin) && name.endsWith(key)) {
      const entry = parse(name);
      if (entry?.plugin === plugin && entry.key === key) {
        entries.push(entry);
      }
    }
  }
  return entries;
}

/** What a plugin's hold says about the file, or undefined without a hold. */
export function heldInfo(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  const entries = entriesOf(doc, block, plugin, key);
  return entries.length
    ? readRefs(
        entries.map(({ name }) => [name, doc.getMap(rootName(block)).get(name)])
      )[0].info
    : undefined;
}

/**
 * Undo of a release restores each entry under its old name, also the entries of
 * other clients. One of them can be writing its entry again at the same time,
 * and Redo here would then delete that hold as well. So the restored entry
 * becomes one of this client before anyone sees the transaction.
 */
function ownRestoredHolds({
  doc,
  origin,
  changed,
  beforeState,
}: Y.Transaction) {
  if (!(origin instanceof Y.UndoManager)) {
    return;
  }
  const start = beforeState.get(doc.clientID) ?? 0;
  for (const [type, names] of changed) {
    if (type._item || !Y.findRootTypeKey(type).startsWith(blockRefs + ':')) {
      continue;
    }
    for (const name of names) {
      const item = name === null ? undefined : type._map.get(name);
      const entry = item && parse(name as string);
      if (
        !entry ||
        entry.client === String(doc.clientID) ||
        item.deleted ||
        item.id.client !== doc.clientID ||
        item.id.clock < start
      ) {
        continue;
      }
      const { plugin, key, step } = entry;
      const { left } = item;
      if (left) {
        left.right = null;
        type._map.set(entry.name, left);
      } else {
        type._map.delete(entry.name);
      }
      item.left = null;
      item.origin = null;
      item.parentSub = `${plugin}$${doc.clientID}${step ? '.' : '-'}${item.id.clock}:${key}`;
      type._map.set(item.parentSub, item);
      names.add(item.parentSub);
    }
  }
}

// Only documents in which this session deleted a hold need the listener. It has
// to stay, because the Undo step can outlive the plugin.
const deletedFrom = new WeakSet<Y.Doc>();

function deleteHolds(
  doc: Y.Doc,
  block: string | undefined,
  entries: { name: string }[]
) {
  if (!entries.length) {
    return;
  }
  // The workspace has no Undo.
  if (block !== undefined && !deletedFrom.has(doc)) {
    deletedFrom.add(doc);
    doc.on('beforeObserverCalls', ownRestoredHolds);
  }
  const refs = doc.getMap(rootName(block));
  entries.forEach(({ name }) => refs.delete(name));
}

/**
 * Hold a file for a block, or for the workspace when `doc` is its root, until
 * it is released. This writes even if the hold exists: another device can be
 * releasing it at the same time, and only a new entry outlives that. It takes
 * the place of all other entries, which add nothing to it.
 */
export function retainBlob(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string,
  details: BlobInfo = {}
) {
  const value = { ...heldInfo(doc, block, plugin, key), ...details };
  const name = `${plugin}$${doc.clientID}:${key}`;
  const others = entriesOf(doc, block, plugin, key).filter(
    entry => entry.name !== name
  );
  deleteHolds(doc, block, others);
  doc.getMap(rootName(block)).set(name, value);
}

/** Hold a file as part of the Undo step that the running transaction makes. */
export function retainInStep(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string,
  details: BlobInfo = {}
) {
  doc
    .getMap(rootName(block))
    .set(`${plugin}$${doc.clientID}.step:${key}`, details);
}

// Every session that edits a block can leave an entry.
const maxStepEntries = 8;

/**
 * Write the hold of an earlier Undo step again, in a transaction that no Undo
 * history records. That step must still release it. Yjs therefore learns that
 * the new entry continues the old one, as for an entry that Redo restores.
 * Returns false if no step of this session holds the file.
 */
export function renewStep(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string,
  details: BlobInfo = {}
) {
  const own = entriesOf(doc, block, plugin, key).find(
    ({ client, step }) => step && client === String(doc.clientID)
  );
  if (!own) {
    return false;
  }
  const refs = doc.getMap(rootName(block));
  const old = refs._map.get(own.name);
  refs.set(own.name, { ...info(refs.get(own.name)), ...details });
  if (old) {
    old.redone = refs._map.get(own.name)?.id ?? null;
  }
  return true;
}

/** Whether a step of this session holds the file. */
export const heldByStep = (
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) =>
  entriesOf(doc, block, plugin, key).some(
    ({ client, step }) => step && client === String(doc.clientID)
  );

/**
 * Replace the entries that many earlier sessions left by one. If one of these
 * sessions is still open, its Undo can then no longer release the file.
 */
export function foldSteps(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  const others = entriesOf(doc, block, plugin, key).filter(
    ({ client, step }) => step && client !== String(doc.clientID)
  );
  if (others.length > maxStepEntries) {
    const value = heldInfo(doc, block, plugin, key);
    deleteHolds(doc, block, others);
    doc.getMap(rootName(block)).set(`${plugin}$${doc.clientID}:${key}`, value);
  }
}

/** Block `to` also needs the files of block `from`, in the same Undo step. */
export function copyBlockRefs(doc: Y.Doc, from: string, to: string) {
  const refs = doc.getMap(rootName(to));
  for (const { plugin, key, info } of readBlockRefs(doc, from)) {
    // The clock makes this an entry of its own for each copied block.
    const clock = Y.getState(doc.store, doc.clientID);
    refs.set(`${plugin}$${doc.clientID}.${clock}:${key}`, info);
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
  if (!keys || !name.startsWith(blockRefs + ':')) {
    return false;
  }
  const hold = (name: string) => {
    const entry = parse(name);
    return entry ? `${entry.plugin}:${entry.key}` : name;
  };
  const changes = new Y.YMapEvent(map, transaction, keys).keys;
  // Nobody may have read a root from another device as a map yet.
  const now = [...map._map].flatMap(([name, item]) =>
    item.deleted ? [] : [name]
  );
  const after = new Set(now.map(hold));
  const before = new Set(now.filter(name => !changes.has(name)).map(hold));
  for (const [name, { action }] of changes) {
    if (action !== 'add') {
      before.add(hold(name));
    }
  }
  return [...changes.keys()]
    .map(hold)
    .every(held => before.has(held) && after.has(held));
}

export function releaseBlob(
  doc: Y.Doc,
  block: string | undefined,
  plugin: string,
  key: string
) {
  deleteHolds(doc, block, entriesOf(doc, block, plugin, key));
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
    for (const ref of readRefs(doc.getMap(root).entries())) {
      if (ref.plugin === plugin) {
        yield { key: ref.key, block, ...ref.info };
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

/** Check references from another peer or an archive, one for each hold. */
export function readRefs(entries: Iterable<[string, unknown]>) {
  const refs = new Map<
    string,
    { plugin: string; key: string; info: BlobInfo }
  >();
  for (const [name, value] of entries) {
    const entry = parse(name);
    if (!entry) {
      continue;
    }
    const { plugin, key, step } = entry;
    const known = refs.get(`${plugin}:${key}`)?.info;
    refs.set(`${plugin}:${key}`, {
      plugin,
      key,
      // The lasting entry is the one that `put` writes with the current type.
      info: step ? { ...info(value), ...known } : { ...known, ...info(value) },
    });
  }
  return [...refs.values()];
}

type Found = (text: string) => void;

// The names of the entries and formats in a shared type and all it holds, of
// whatever type it is. The public methods hide formats that a later one ended,
// and the server cannot tell these from others.
function visitType(type: Y.AbstractType<any>, found: Found) {
  for (const [key, item] of type._map) {
    if (!item.deleted) {
      found(key);
      visit(item.content.getContent().at(-1), found);
    }
  }
  let whole = '';
  let part = '';
  for (let item = type._start; item; item = item.right as Y.Item | null) {
    const { content, deleted } = item;
    if (deleted) {
      continue;
    }
    if (content instanceof Y.ContentString) {
      whole += content.str;
      part += content.str;
      continue;
    }
    // This can cut a key into pieces, or stand between it and its neighbours.
    found(part);
    part = '';
    if (content instanceof Y.ContentFormat) {
      found(content.key);
      visit(content.value, found);
    } else {
      content.getContent().forEach(value => visit(value, found));
    }
  }
  found(part);
  found(whole);
}

function visit(value: unknown, found: Found) {
  if (typeof value === 'string') {
    found(value);
  } else if (value instanceof Uint8Array) {
    found(new TextDecoder().decode(value));
  } else if (value instanceof Y.AbstractType) {
    visitType(value, found);
  } else if (Array.isArray(value)) {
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
 * workspace root. Besides references, this counts every key in the values and
 * texts of plugins, in the properties of their blocks and in databases: older
 * plugins, and plugins that forget to hold their files, must not lose them. A
 * key too many only keeps a file.
 */
export function pluginBlobKeys(doc: Y.Doc, known: ReadonlySet<string>) {
  const used = new Set<string>();
  const add = (key: string) => {
    if (known.has(key)) {
      used.add(key);
    }
  };
  const found = (text: string) => {
    add(text);
    // SHA-256 in padded URL-safe Base64, which a URL can encode, even twice.
    for (const { index } of text.matchAll(/=|%(?:25){0,9}3d/gi)) {
      const digest = text.slice(Math.max(index - 43, 0), index);
      if (/^[\w-]{43}$/.test(digest)) {
        add(digest + '=');
      }
    }
    // Or in hexadecimal digits. Letters before or after it can look like
    // digits, as in `%2F` or `\b`.
    for (const { index } of text.matchAll(/(?<![0-9a-f])[0-9a-f]{64}/gi)) {
      let end = index + 64;
      add(text.slice(index, end));
      // An expression for millions of digits would exceed the call stack.
      while (/[0-9a-f]/i.test(text.charAt(end))) {
        end++;
      }
      add(text.slice(end - 64, end));
    }
  };
  for (const [root, type] of doc.share) {
    if (root === workspaceRefs || root.startsWith(blockRefs + ':')) {
      if (
        root === workspaceRefs ||
        exists(doc, root.slice(blockRefs.length + 1))
      ) {
        for (const [name, item] of type._map) {
          if (!item.deleted && name.includes(':')) {
            add(name.slice(name.indexOf(':') + 1));
          }
        }
      }
    } else if (
      root === 'plugin-settings' ||
      ['ext:', 'ext-text:', 'plugin:'].some(prefix => root.startsWith(prefix))
    ) {
      visitType(type, found);
    }
  }
  for (const block of doc.getMap('blocks').values()) {
    if (!(block instanceof Y.Map)) {
      continue;
    }
    const flavour = block.get('sys:flavour');
    // Plugins can write files into the cells of a database, which AFFiNE ignores.
    if (
      typeof flavour === 'string' &&
      (!flavour.startsWith('affine:') || flavour === 'affine:database')
    ) {
      visitType(block, found);
    }
  }
  return used;
}
