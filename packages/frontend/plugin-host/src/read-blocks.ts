import * as Y from 'yjs';

import {
  type Contributions,
  type CustomBlock,
  readProperties,
} from './contributions';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { copy, type Json } from './json';
import { abortable } from './lifetime';
import {
  assertReadable,
  callSignal,
  isDenied,
  patience,
  whenOpen,
} from './read-permission';
import { recordMaps } from './records';
import { textEntries } from './shared-text';
import { readTable, tableFlavour } from './tables';
import type { Workspace, WorkspaceInfo } from './workspace';

export type TextRun = { insert: Json; attributes?: Record<string, Json> };
export type Block = {
  id: string;
  flavour: string;
  children: string[];
  text: string;
  textRuns?: TextRun[];
  props: Record<string, Json>;
  records?: Record<string, Json>;
  texts?: Record<string, string>;
  custom?: CustomBlock;
};
export type ReadOptions = {
  textRuns?: boolean;
  records?: boolean;
  flavours?: string[];
  signal?: AbortSignal;
};

const isPending = ({ store }: Y.Doc) =>
  !!store.pendingStructs || !!store.pendingDs;

/**
 * Whether this device has the content of a loaded note. The app also calls a
 * note loaded if its storage has nothing for it. A note that was created since
 * the app started only has its blocks to show for it.
 */
export function isReady(workspace: Workspace, id: string, doc: Y.Doc) {
  return (
    !isPending(doc) &&
    (doc.getMap('blocks').size > 0 ||
      (workspace.engine.doc.localState?.(id).ready ?? true))
  );
}

/** Wait a limited time for content to arrive, and tell whether it did. */
export async function waitForContent(
  signal: AbortSignal,
  workspace: Workspace,
  id: string,
  doc: Y.Doc
) {
  const ready = () => isReady(workspace, id, doc);
  if (ready()) {
    return true;
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  const check = () => {
    if (ready()) {
      resolve();
    }
  };
  doc.on('afterTransaction', check);
  const timer = setTimeout(resolve, patience);
  try {
    await abortable(signal, promise);
  } finally {
    clearTimeout(timer);
    doc.off('afterTransaction', check);
  }
  return ready();
}

/** All records that a plugin has for a block. */
export const recordEntries = (doc: Y.Doc, plugin: string, block: string) =>
  copy(
    Object.fromEntries(
      recordMaps(doc, `ext:${plugin}`, block).flatMap(map => [...map])
    )
  ) as Record<string, Json>;

function decode(
  contributions: Contributions | undefined,
  flavour: string,
  block: Y.Map<unknown>
): CustomBlock | undefined {
  const spec = contributions?.blocks.get(flavour);
  if (!spec) {
    return undefined;
  }
  let shown = block;
  if (spec.editableText) {
    const blocks = block.doc?.getMap<Y.Map<unknown>>('blocks').values() ?? [];
    for (const parent of blocks) {
      const children = parent.get('sys:children');
      if (
        children instanceof Y.Array &&
        children.toArray().includes(block.get('sys:id'))
      ) {
        // Without its line, the block has only its own text.
        if (parent.get('sys:flavour') === 'affine:paragraph') {
          shown = parent;
        }
        break;
      }
    }
  }
  try {
    return {
      flavour,
      text: String(shown.get('prop:text') ?? ''),
      props: readProperties(spec, key => block.get('prop:' + key)),
    };
  } catch {
    // The stored fields are not what the plugin expects. `props` has them.
    return undefined;
  }
}

// Yjs types its JSON as any, which would satisfy any published type.
export function snapshot(
  { contributions, id: plugin }: Pick<DataContext, 'contributions' | 'id'>,
  id: string,
  block: Y.Map<unknown>,
  { textRuns, records }: ReadOptions = {}
) {
  const raw: Record<string, Json> = block.toJSON();
  const flavour = raw['sys:flavour'] as string;
  const text = textRuns && block.get('prop:text');
  const custom = decode(contributions, flavour, block);
  return copy<Block>({
    id,
    flavour,
    children: (raw['sys:children'] ?? []) as string[],
    text: String(raw['prop:text'] ?? raw['prop:title'] ?? ''),
    ...(textRuns
      ? { textRuns: text instanceof Y.Text ? text.toDelta() : [] }
      : {}),
    props: Object.fromEntries(
      Object.entries(raw)
        .filter(([key]) => key.startsWith('prop:'))
        .map(([key, value]) => [key.slice(5), value])
        // The stored fields of a table say nothing without their order.
        .concat(flavour === tableFlavour ? [['cells', readTable(block)]] : [])
    ),
    ...(records &&
      block.doc && {
        records: recordEntries(block.doc, plugin, id),
        texts: textEntries(block.doc, id, plugin),
      }),
    ...(custom && { custom }),
  });
}

export const versionOf = (timestamp: Date | undefined) =>
  timestamp ? String(timestamp.getTime()) : '';

export function wantedFlavours({ flavours }: ReadOptions) {
  if (flavours !== undefined && !Array.isArray(flavours)) {
    throw new PluginError('invalid', 'Expected a list of flavours');
  }
  return flavours && new Set(flavours);
}

/**
 * Read a note, open or not, without opening it. The version is that of what is
 * stored, and empty while it could be newer than the content.
 */
export async function withNote<T>(
  { binding, lifetime }: DataContext,
  ws: WorkspaceInfo,
  docId: string,
  signal: AbortSignal | undefined,
  read: (doc: Y.Doc) => T,
  versioned = false
) {
  signal?.throwIfAborted();
  const bound = binding.bindDocument(ws, docId, lifetime);
  if (!bound) {
    return undefined;
  }
  const { workspace, document, waitForLoad } = bound;
  const { storage } = workspace.engine.doc;
  // Access can be lost while the note loads.
  const validate = () => {
    signal?.throwIfAborted();
    bound.validate();
    assertReadable(binding, workspace, docId);
  };
  validate();
  // Local storage reads are not interruptible, only abandoned. Avoid decoding
  // a large snapshot after the requesting panel has gone away.
  const ask = async <T>(work: Promise<T>) => {
    try {
      return await abortable(callSignal(binding, lifetime, signal), work);
    } finally {
      validate();
    }
  };
  if (!document.loaded) {
    binding.watchStorage(workspace);
    const record = await ask(
      whenOpen(storage, storage => storage.getDoc(docId))
    );
    // An editor may have opened during the storage read. Prefer its
    // current state, including edits that have not been flushed yet.
    if (!document.loaded) {
      if (!record) {
        return undefined;
      }
      const temporary = new Y.Doc({ guid: docId });
      try {
        Y.applyUpdate(temporary, record.bin);
        // An empty update is stored for a note that nobody has written to.
        if (isPending(temporary) || !temporary.store.clients.size) {
          return undefined;
        }
        return {
          result: read(temporary),
          version: versionOf(record.timestamp),
        };
      } finally {
        temporary.destroy();
      }
    }
  }
  // A plugin that loaded it can be done with it in the meantime.
  const release = bound.use();
  try {
    await waitForLoad(signal);
    validate();
    const clock = versioned && (await ask(currentVersion(workspace, docId)));
    if (!isReady(workspace, docId, document.spaceDoc)) {
      return undefined;
    }
    return {
      // Changes of another window can be stored, and not be in this note yet.
      version: clock && !isUpdating(workspace, docId) ? clock : '',
      result: read(document.spaceDoc),
    };
  } finally {
    release();
  }
}

/** The blocks of a note, with the version of the note. */
export async function readNote(
  context: DataContext,
  ws: WorkspaceInfo,
  docId: string,
  ids: string[] | undefined,
  input: ReadOptions = {},
  versioned = false
) {
  const options = { ...input };
  const { signal } = options;
  signal?.throwIfAborted();
  const flavours = wantedFlavours(options);
  const keys = ids && new Set(ids);
  const read = (doc: Y.Doc) => {
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    const result = [];
    for (const key of keys ?? [...blocks.keys()]) {
      const block = blocks.get(key);
      if (
        block instanceof Y.Map &&
        (!flavours || flavours.has(String(block.get('sys:flavour'))))
      ) {
        result.push(snapshot(context, key, block, options));
      }
    }
    return result;
  };
  const note = await withNote(context, ws, docId, signal, read, versioned);
  return note && { blocks: note.result, version: note.version };
}

/** Without an answer the content is still good, only its version is unknown. */
async function currentVersion(workspace: Workspace, id: string) {
  try {
    const clock = await workspace.engine.doc.storage.getDocTimestamp?.(id);
    return versionOf(clock?.timestamp);
  } catch {
    return '';
  }
}

/** Whether this page still has to store or apply a change of a loaded note. */
const isUpdating = (workspace: Workspace, id: string) =>
  workspace.engine.doc.localState?.(id).updating ?? false;

export async function readVersions(
  { binding, lifetime, check }: DataContext,
  ws: WorkspaceInfo,
  external?: AbortSignal
) {
  check();
  const workspace = binding.require(ws);
  const { docs } = workspace.docCollection;
  const signal = callSignal(binding, lifetime, external);
  signal.throwIfAborted();
  const { storage } = workspace.engine.doc;
  const clocks = await abortable(
    signal,
    whenOpen(
      storage,
      async (storage): Promise<Record<string, Date>> =>
        (await storage.getDocTimestamps?.()) ?? {}
    )
  );
  const versions: Record<string, string> = {};
  for (const [id, timestamp] of Object.entries(clocks)) {
    if (
      binding.hasDocument(id) &&
      !isDenied(binding, workspace, id) &&
      !(docs.get(id)?.loaded && isUpdating(workspace, id))
    ) {
      versions[id] = versionOf(timestamp);
    }
  }
  return versions;
}
