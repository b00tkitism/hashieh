import * as Y from 'yjs';

import {
  type BlobInfo,
  blockRefs,
  readBlockRefs,
  readWorkspaceRefs,
  refOwner,
  releaseBlob,
} from './blob-refs';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { identifier } from './manifest';
import { isDenied, patience, whenOpen } from './read-permission';
import { recordBlock, recordNamespace, removedSuffix } from './records';
import { readShared, settingsKeys } from './shared-settings';
import { clearText, parseTextRoot } from './shared-text';
import { localRecordData } from './structured-records-local';
import { userMap } from './user-storage';
import type { Workspace, WorkspaceBinding } from './workspace';

// Turning a plugin off or removing it keeps what it saved in the workspace,
// because other members may still use it. This finds that data and, once the
// user has confirmed it, deletes it. Blocks and text of notes are never
// touched, and neither are the files themselves: other plugins or blocks can
// use the same ones, and the app lists those that nobody uses.

const origin = 'affine-ext:purge';
/** Notes that are read at the same time. */
const concurrency = 4;

export type PluginData = {
  /** Values for all members, in `storage.workspace`. */
  shared: number;
  settings: number;
  /** Values of this user, in `storage.user`. Nobody can see those of others. */
  own: number;
  /** Values beside blocks, and the notes that have them. */
  records: number;
  notes: number;
  files: number;
  /** Of the files whose size is known. */
  fileBytes: number;
  /** Of everything but the files. */
  bytes: number;
  /** Notes that may still have data. */
  left: { id: string; reason: 'missing' | 'denied' | 'failed' }[];
};

export type PurgeOptions = {
  /** Delete what is found. */
  remove?: boolean;
  signal: AbortSignal;
  /** Throws if the plugin may be writing. Called again before every change. */
  check: () => void;
  onProgress?: (done: number, total: number) => void;
  /** The server is slow to say whether the account may delete the data. */
  onWaiting?: () => void;
};

type Found = {
  count: number;
  bytes: number;
  files: Map<string, BlobInfo>;
  /** Runs in a transaction. */
  removals: (() => void)[];
};

const sizeOf = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value) ?? '').length;

function found(): Found {
  return { count: 0, bytes: 0, files: new Map(), removals: [] };
}

function addFiles(
  { files, removals }: Found,
  doc: Y.Doc,
  block: string | undefined,
  plugin: string
) {
  const refs =
    block === undefined ? readWorkspaceRefs(doc) : readBlockRefs(doc, block);
  for (const { plugin: owner, key, info } of refs) {
    if (owner === plugin) {
      files.set(key, { ...files.get(key), ...info });
      removals.push(() => releaseBlob(doc, block, plugin, key));
    }
  }
}

function addMap(
  result: Found,
  map: Y.Map<unknown>,
  names = [...map.keys()],
  anchors = false
) {
  if (names.length) {
    for (const name of names) {
      const value = map.get(name);
      // Entries for joined lines and in older snapshots hold a map of their
      // own. The others there only note what was removed before.
      if (value instanceof Y.Map) {
        result.count += anchors ? 1 : value.size;
      } else if (!name.endsWith(removedSuffix)) {
        result.count++;
      }
      result.bytes += sizeOf(name) + sizeOf(value);
    }
    result.removals.push(() => names.forEach(name => map.delete(name)));
  }
}

/** What a plugin keeps beside the blocks of one note. */
function inNote(doc: Y.Doc, plugin: string) {
  const result = found();
  for (const name of doc.share.keys()) {
    const text = parseTextRoot(name);
    if (text?.plugin === plugin) {
      const { length } = doc.getText(name);
      if (length) {
        result.count++;
        result.bytes += sizeOf(doc.getText(name).toString());
        result.removals.push(() => clearText(doc, name));
      }
    } else if (name.startsWith(blockRefs + ':')) {
      // Also of blocks that are gone.
      addFiles(result, doc, recordBlock(name), plugin);
    } else if (recordNamespace(name) === 'ext:' + plugin) {
      addMap(
        result,
        doc.getMap(name),
        undefined,
        name.startsWith('ext:' + plugin + '$anchors:')
      );
    }
  }
  return result;
}

/**
 * Whether an entry of a root in a note belongs to a plugin. Null stands for
 * what is not in a map.
 */
function belongsTo(plugin: string, name: string, entry: string | null) {
  return name.startsWith(blockRefs + ':')
    ? entry !== null && refOwner(entry) === plugin
    : parseTextRoot(name)?.plugin === plugin ||
        recordNamespace(name) === 'ext:' + plugin;
}

// An edit of a note that can be undone keeps what it changed outside of the
// note, see note-undo.ts. So this remembers when the data of a plugin was
// deleted from which note.
const purges = new WeakMap<Workspace, Map<string, Map<string, number>>>();
let clock = 0;

/** For wasPurged(). */
export const purgeTime = () => clock;

function markPurged(workspace: Workspace, note: string, plugin: string) {
  const notes = purges.get(workspace) ?? new Map<string, Map<string, number>>();
  purges.set(workspace, notes);
  const plugins = notes.get(note) ?? new Map<string, number>();
  notes.set(note, plugins);
  plugins.set(plugin, ++clock);
}

/** Whether the user has deleted the data at this place in a note since then. */
export function wasPurged(
  workspace: Workspace,
  note: string,
  [name, entry]: string[],
  since: number
) {
  const plugins = purges.get(workspace)?.get(note) ?? [];
  return [...plugins].some(
    ([plugin, time]) => time > since && belongsTo(plugin, name, entry ?? null)
  );
}

/**
 * Undo in any editor of this note, also one that is closed now, could bring
 * back what was changed or deleted before. Yjs keeps such values for it, so this
 * frees them, as Yjs does with deleted values that no history needs. For other
 * devices nothing changes. Call it outside of transactions.
 */
function forget(doc: Y.Doc, plugin: string) {
  const roots = new Map<unknown, string>();
  for (const [name, root] of doc.share) {
    if (name.startsWith('ext')) {
      roots.set(root, name);
    }
  }
  if (!roots.size) {
    return;
  }
  for (const structs of doc.store.clients.values()) {
    // This replaces structs in the list, but adds and removes none.
    for (const item of structs) {
      if (!(item instanceof Y.Item) || !item.deleted) {
        continue;
      }
      let top = item;
      let parent = top.parent as Y.AbstractType<unknown>;
      while (parent._item) {
        top = parent._item;
        parent = top.parent as Y.AbstractType<unknown>;
      }
      const name = roots.get(parent);
      if (name !== undefined && belongsTo(plugin, name, top.parentSub)) {
        item.keep = false;
        item.gc(doc.store, false);
      }
    }
  }
}

/** What a plugin keeps in the workspace itself. */
function inRoot(doc: Y.Doc, plugin: string) {
  const [shared, settings] = [found(), found()];
  // Reading a root that does not exist would create it.
  if (doc.share.has('plugin:' + plugin)) {
    addMap(shared, doc.getMap('plugin:' + plugin));
  }
  addFiles(shared, doc, undefined, plugin);
  if (doc.share.has('plugin-settings')) {
    const keys = settingsKeys(doc, plugin);
    addMap(settings, doc.getMap('plugin-settings'), keys);
  }
  return { shared, settings };
}

function inUserData(doc: Y.Doc, plugin: string) {
  const result = found();
  if (doc.share.has(userMap(plugin))) {
    addMap(result, doc.getMap(userMap(plugin)));
  }
  return result;
}

/** The origin keeps this out of Undo. */
function removeFrom(doc: Y.Doc, ...parts: Found[]) {
  doc.transact(
    () => parts.forEach(({ removals }) => removals.forEach(run => run())),
    origin
  );
}

/** Yjs stores the names of roots as plain UTF-8. */
const mentions = (update: Uint8Array, plugin: string) =>
  new TextDecoder('latin1').decode(update).includes(plugin);

/**
 * Handle one note. A closed one is changed in storage, from where the change
 * reaches the server and every open copy, so that a workspace with thousands
 * of notes is never in memory as a whole. Such a change only deletes, so it
 * merges with everything that others write meanwhile.
 */
async function visit(
  workspace: Workspace,
  id: string,
  plugin: string,
  ended: AbortSignal,
  approve?: () => Promise<boolean>
): Promise<Found | 'missing' | 'denied'> {
  // Permission can take a request, during which the note can open or close.
  let approved = !approve;
  for (;;) {
    const document = workspace.docCollection.docs.get(id);
    if (!document) {
      return found();
    }
    const isLive =
      document.loaded && document.spaceDoc.getMap('blocks').size > 0;
    if (isLive) {
      const data = inNote(document.spaceDoc, plugin);
      if (!approve) {
        return data;
      }
      // Even without data now, Undo can still have some.
      if (approved || !data.removals.length) {
        removeFrom(document.spaceDoc, data);
        forget(document.spaceDoc, plugin);
        return data;
      }
    } else {
      const { storage } = workspace.engine.doc;
      const record = await abortable(
        ended,
        whenOpen(storage, storage => storage.getDoc(id))
      );
      if (!record) {
        return 'missing';
      }
      if (!mentions(record.bin, plugin)) {
        return found();
      }
      const copy = new Y.Doc({ guid: id });
      try {
        Y.applyUpdate(copy, record.bin);
        const data = inNote(copy, plugin);
        if (!data.removals.length || !approve) {
          return data;
        }
        if (approved) {
          const updates: Uint8Array[] = [];
          copy.on('update', update => updates.push(update));
          removeFrom(copy, data);
          await storage.pushDocUpdate(
            { docId: id, bin: Y.mergeUpdates(updates) },
            origin
          );
          return data;
        }
      } finally {
        copy.destroy();
      }
    }
    if (!(await approve())) {
      return 'denied';
    }
    approved = true;
  }
}

/** It is gone for everyone, so this is for owners and admins. */
function assertManager(allowed: boolean | undefined) {
  if (allowed === undefined) {
    throw new PluginError('offline', 'The server cannot be reached');
  }
  if (!allowed) {
    throw new PluginError(
      'permission_denied',
      'Only an owner or admin of the workspace can delete this data'
    );
  }
}

/**
 * Count what a plugin keeps in the open workspace, or delete it with `remove`.
 * A deletion that is cancelled or fails can be repeated.
 */
export async function pluginData(
  binding: WorkspaceBinding,
  plugin: string,
  { remove = false, signal, check, onProgress, onWaiting }: PurgeOptions
): Promise<PluginData> {
  const workspace = binding.require();
  const ended = AbortSignal.any([signal, binding.session]);
  const validate = () => {
    ended.throwIfAborted();
    check();
    if (remove) {
      binding.writable();
      assertManager(binding.canManageWorkspace);
    }
  };
  validate();
  if (remove && binding.managePermission) {
    const timer = setTimeout(() => onWaiting?.(), patience);
    try {
      const allowed = binding.managePermission(workspace);
      assertManager(await abortable(ended, allowed));
    } finally {
      clearTimeout(timer);
    }
    validate();
  }

  const { rootYDoc, docCollection } = workspace;
  const { shared, settings } = inRoot(rootYDoc, plugin);
  const { files } = shared;
  const userDoc = binding.userData?.(workspace).current();
  const own = userDoc ? inUserData(userDoc, plugin) : found();

  const result: PluginData = {
    shared: shared.count,
    settings: countSettings(rootYDoc, plugin) || settings.count,
    own: own.count,
    records: 0,
    notes: 0,
    files: 0,
    fileBytes: 0,
    bytes: shared.bytes + settings.bytes + own.bytes,
    left: [],
  };

  // Notes in Trash as well: they can be restored.
  const ids = [...docCollection.docs.keys()];
  const read = async (id: string) => {
    const approve = async () => {
      const permission = await binding.docPermission?.(workspace, id);
      validate();
      return permission ? permission() : binding.canWriteWorkspace;
    };
    try {
      let data: Awaited<ReturnType<typeof visit>> = 'denied';
      if (!isDenied(binding, workspace, id)) {
        // Before, for an Undo while this reads the note, and after, for an edit
        // that still found the data.
        if (remove) {
          markPurged(workspace, id, plugin);
        }
        data = await visit(
          workspace,
          id,
          plugin,
          ended,
          remove ? approve : undefined
        );
        if (remove && typeof data !== 'string') {
          markPurged(workspace, id, plugin);
        }
      }
      if (typeof data === 'string') {
        result.left.push({ id, reason: data });
        return;
      }
      result.records += data.count;
      result.notes += data.removals.length ? 1 : 0;
      result.bytes += data.bytes;
      data.files.forEach((info, key) =>
        files.set(key, { ...files.get(key), ...info })
      );
    } catch (error) {
      validate();
      console.warn('Plugin data of a note', error);
      result.left.push({ id, reason: 'failed' });
    }
  };
  onProgress?.(0, ids.length);
  for (let start = 0; start < ids.length; start += concurrency) {
    await Promise.all(ids.slice(start, start + concurrency).map(read));
    onProgress?.(Math.min(start + concurrency, ids.length), ids.length);
    // Reading and decoding can take most of a frame.
    await new Promise(resolve => setTimeout(resolve, 0));
    validate();
  }

  if (remove) {
    // Last, and again as it is now, so that the user still finds the rest if
    // the notes were not finished.
    const now = inRoot(rootYDoc, plugin);
    removeFrom(rootYDoc, now.shared, now.settings);
    if (userDoc) {
      removeFrom(userDoc, inUserData(userDoc, plugin));
    }
  }
  if (workspace.flavour === 'local') {
    validate();
    const local = await localRecordData(workspace.id, plugin, validate, remove);
    validate();
    result.shared += local.count;
    result.bytes += local.bytes;
    result.files += local.files;
    result.fileBytes += local.fileBytes;
  }
  result.files += files.size;
  for (const { size = 0 } of files.values()) {
    result.fileBytes += size;
  }
  return result;
}

/** One setting can be saved in several formats. */
function countSettings(root: Y.Doc, plugin: string) {
  const formats = [...readShared(root, plugin).values()];
  return new Set(formats.flatMap(Object.keys)).size;
}

/** Plugins that have something in the workspace itself, without its notes. */
export function pluginsWithData(root: Y.Doc) {
  const plugins = new Set<string>();
  for (const name of root.share.keys()) {
    if (name.startsWith('plugin:') && root.getMap(name).size) {
      plugins.add(name.slice('plugin:'.length));
    }
  }
  if (root.share.has('plugin-settings')) {
    for (const key of root.getMap('plugin-settings').keys()) {
      plugins.add(key.split('@')[0]);
    }
  }
  readWorkspaceRefs(root).forEach(({ plugin }) => plugins.add(plugin));
  return [...plugins].filter(id => identifier.safeParse(id).success).sort();
}
