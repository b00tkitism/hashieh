import {
  type BlockSnapshot,
  type DocSnapshot,
  DocSnapshotSchema,
} from '@blocksuite/affine/store';
import { sha } from '@blocksuite/global/utils';
import * as Y from 'yjs';

import { blockRefs } from './blob-refs';
import { services } from './doc-writes';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import type { NativePage } from './native-page';
import type { TransferAccess } from './native-transfer-access';
import {
  blobId,
  invalidArchive,
  largeTransfer,
  maxBlocks,
  maxBytes,
  maxDepth,
  maxEntry,
  maxFiles,
  unavailableTransfer,
} from './native-transfer-types';
import { validId } from './reviewed-note';

export type Snapshot = ReturnType<typeof inspectSnapshot>;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Validate shape and size before the recursive converter touches the file.
 * Capture link targets without opening other pages or resolving their names. */
export function inspectSnapshot(bytes: Uint8Array) {
  if (bytes.length > maxEntry) throw largeTransfer();
  let snapshot: DocSnapshot;
  const targets = new Set<string>();
  const files = new Set<string>();
  const blocks = new Map<string, BlockSnapshot>();
  let records = false;
  let nodes = 0;
  const inspect = (item: unknown, depth: number, links: boolean) => {
    if (!item || typeof item !== 'object') return;
    if (depth > maxDepth * 2 || ++nodes > 200000) throw largeTransfer();
    for (const [name, value] of Object.entries(item)) {
      if (
        name === '__proto__' ||
        name === 'constructor' ||
        name === 'prototype'
      )
        throw invalidArchive();
      if (links && (name === 'docId' || name === 'pageId') && value) {
        if (!validId(value)) throw invalidArchive();
        targets.add(value);
      }
      inspect(value, depth + 1, links && name !== 'pluginData');
    }
  };
  try {
    const input: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    );
    inspect(input, 0, true);
    snapshot = DocSnapshotSchema.parse(input);
  } catch (error) {
    if (error instanceof PluginError) throw error;
    throw invalidArchive();
  }
  const { meta } = snapshot;
  if (
    !validId(meta.id) ||
    meta.title.length > 10000 ||
    snapshot.blocks.flavour !== 'affine:page'
  )
    throw invalidArchive();
  const file = (value: string) => {
    if (!blobId.test(value)) throw invalidArchive();
    files.add(value);
    if (files.size > maxFiles) throw largeTransfer();
  };
  const walk = (block: BlockSnapshot, depth: number) => {
    if (blocks.size >= maxBlocks || depth > maxDepth) throw largeTransfer();
    if (
      !validId(block.id) ||
      blocks.has(block.id) ||
      block.flavour.length > 160
    )
      throw invalidArchive();
    blocks.set(block.id, block);
    if (
      block.flavour === 'affine:image' ||
      block.flavour === 'affine:attachment'
    ) {
      const key = block.props.sourceId;
      if (typeof key !== 'string') throw invalidArchive();
      block.props.sourceId = key.replace(/^\//, '');
      file(String(block.props.sourceId));
    }
    const extra = block.pluginData;
    if (extra !== undefined) {
      records = true;
      if (!isObject(extra)) throw invalidArchive();
      const refs = extra[blockRefs + ':records'];
      if (refs !== undefined) {
        if (!isObject(refs)) throw invalidArchive();
        for (const name of Object.keys(refs))
          file(name.slice(name.indexOf(':') + 1));
      }
    }
    for (const child of block.children) walk(child, depth + 1);
  };
  walk(snapshot.blocks, 0);
  if (!snapshot.blocks.children.some(child => child.flavour === 'affine:note'))
    throw unavailableTransfer();
  return { snapshot, blocks, targets, files, records, bytes: bytes.length };
}

export async function capturePage(access: TransferAccess, page: NativePage) {
  const { workspace, signal } = access;
  const { id, body } = page.note;
  const content = Y.encodeStateAsUpdate(body);
  if (content.length > maxBytes) throw largeTransfer();
  const tools = await abortable(
    signal,
    services(access, workspace).converter()
  );
  // Snapshot conversion runs against its own in-memory workspace. No linked
  // documents, extension slots, comments UI or inactive panes are copied.
  const source = tools.source(key => key === id);
  const output = await abortable(
    signal,
    tools.exportNote(
      { ...source, readFile: async () => null },
      { id, content, format: 'snapshot', omitFiles: true, signal }
    )
  );
  if (output.data.size > maxEntry) throw largeTransfer();
  const snapshot = inspectSnapshot(
    new Uint8Array(await abortable(signal, output.data.arrayBuffer()))
  );
  if (
    snapshot.snapshot.meta.id !== id ||
    snapshot.snapshot.meta.title !== page.title(id)
  )
    throw unavailableTransfer();
  for (const target of snapshot.targets) access.include(target);
  if (snapshot.files.size) access.need('storage');
  await access.authorize();
  const assets = new Map<string, Blob>();
  const loadFiles = async () => {
    let size = snapshot.bytes;
    for (const key of snapshot.files) {
      access.check();
      const file = await abortable(signal, source.readFile(key));
      if (!file)
        throw new PluginError(
          'not_downloaded',
          'Download the attachment first'
        );
      size += file.size;
      if (size > maxBytes || file.size > maxEntry) throw largeTransfer();
      if ((await sha(await abortable(signal, file.arrayBuffer()))) !== key)
        throw new PluginError('not_downloaded', 'The attachment is incomplete');
      assets.set(key, file);
    }
    access.check();
  };
  const visual = async () => {
    const fields = tools.source(key => key === id || snapshot.targets.has(key));
    const rendered = await abortable(
      signal,
      tools.exportNote(
        { ...fields, readFile: async key => assets.get(key) ?? null },
        { id, content, format: 'html', signal }
      )
    );
    if (rendered.data.size > maxEntry) throw largeTransfer();
    if (rendered.warnings.some(warning => warning.startsWith('Missing file:')))
      throw unavailableTransfer();
    const html = await abortable(signal, rendered.data.text());
    return { html, assets: rendered.assets };
  };
  return { ...snapshot, assets, loadFiles, visual };
}
