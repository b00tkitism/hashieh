import { extMimeMap } from '@blocksuite/affine/store';
import { sha } from '@blocksuite/global/utils';
import * as Y from 'yjs';

import type { Imported } from './convert';
import { linkCanvas, prepareReplacement } from './copy-blocks';
import type { DataContext } from './doc-handle';
import { readyServices, whenSaved } from './doc-writes';
import { PluginError, stored } from './errors';
import { abortable } from './lifetime';
import type { TransferAccess } from './native-transfer-access';
import { inspectSnapshot, type Snapshot } from './native-transfer-snapshot';
import {
  blobId,
  invalidArchive,
  largeTransfer,
  maxBlocks,
  maxFiles,
  maxNotes,
  unavailableTransfer,
  type Warning,
} from './native-transfer-types';
import { archiveEntries } from './native-transfer-zip';
import { restoreBlockData } from './snapshot';

function readJSON(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw invalidArchive();
  }
}

function parseTypes(bytes: Uint8Array | undefined) {
  const values = new Map<string, string>();
  if (!bytes) return values;
  const raw = readJSON(bytes);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw invalidArchive();
  for (const [id, type] of Object.entries(raw)) {
    if (
      !blobId.test(id) ||
      typeof type !== 'string' ||
      type.length > 256 ||
      /[^\u0020-\u007e]/u.test(type)
    )
      throw invalidArchive();
    values.set(id, type);
  }
  return values;
}

async function unpack(access: TransferAccess, file: File) {
  const { signal } = access;
  const entries = await archiveEntries(file, signal);
  const pages = new Map<string, Snapshot>();
  const warnings = new Set<Warning>();
  const files = new Map<string, Blob>();
  const types = parseTypes(entries.get('asset-types.json'));
  let count = 0;
  for (const [name, bytes] of entries) {
    signal.throwIfAborted();
    if (name.startsWith('workspace/')) {
      warnings.add('workspace-data-skipped');
      continue;
    }
    if (
      name === 'asset-types.json' ||
      name === 'info.json' ||
      (name.endsWith('/') && !bytes.length)
    )
      continue;
    if (name.startsWith('compatibility/')) {
      const row = readJSON(bytes);
      if (
        name !== 'compatibility/plugins.snapshot.json' ||
        !row ||
        typeof row !== 'object' ||
        !('compatibilityNotice' in row) ||
        row.compatibilityNotice !== 'plugins'
      )
        throw invalidArchive();
      continue;
    }
    if (name.startsWith('assets/')) {
      const base = name.slice(7);
      // Native archives can use a MIME subtype as the extension, even
      // when it contains punctuation or extra dots. Never use it as a path.
      const key = base.slice(0, 44);
      const ext = base.slice(45);
      if (
        !blobId.test(key) ||
        files.has(key) ||
        base[44] !== '.' ||
        !/^[\x20-\x7e]{1,256}$/.test(ext) ||
        ext.includes('/')
      )
        throw invalidArchive();
      if (files.size >= maxFiles) throw largeTransfer();
      if ((await sha(bytes.buffer)) !== key) throw invalidArchive();
      files.set(
        key,
        new Blob([bytes], { type: types.get(key) ?? extMimeMap.get(ext) ?? '' })
      );
      continue;
    }
    if (!name.endsWith('.snapshot.json')) throw invalidArchive();
    if (pages.size >= maxNotes) throw largeTransfer();
    const page = inspectSnapshot(bytes);
    if (pages.has(page.snapshot.meta.id)) throw invalidArchive();
    count += page.blocks.size;
    if (count > maxBlocks) throw largeTransfer();
    if (page.records) warnings.add('extension-records');
    pages.set(page.snapshot.meta.id, page);
  }
  if (!pages.size) throw invalidArchive();
  const used = new Map<string, Blob>();
  for (const page of pages.values()) {
    for (const key of page.files) {
      const blob = files.get(key);
      if (!blob) throw invalidArchive();
      used.set(key, blob);
    }
    for (const target of page.targets) {
      if (!pages.has(target)) {
        access.need('notes.read');
        access.include(target);
      }
    }
  }
  // The host never restores workspace data or stores its unrelated files.
  if (used.size) access.need('storage');
  return { pages, files: used, warnings: [...warnings] };
}

type PreparedPage = {
  source: Snapshot;
  id: string;
  content: Imported;
  blocks: Map<string, string>;
};

// The native converter gives each block a fresh ID. Preserve links between
// the imported pages, including references to blocks on another page.
function remap(
  value: unknown,
  ids: Map<string, string>,
  blocks?: Map<string, string>
): unknown {
  if (Array.isArray(value)) return value.map(item => remap(item, ids, blocks));
  if (!value || typeof value !== 'object') return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && (key === 'pageId' || key === 'docId'))
      result[key] = ids.get(item) ?? item;
    else if (blocks && typeof item === 'string' && key === 'blockId')
      result[key] = blocks.get(item) ?? item;
    else if (blocks && key === 'blockIds' && Array.isArray(item))
      result[key] = item.map(id => blocks.get(id) ?? id);
    else result[key] = remap(item, ids, blocks);
  }
  return result;
}

function relink(
  page: PreparedPage,
  all: PreparedPage[],
  ids: Map<string, string>
) {
  const blocks = page.content.doc.getMap<Y.Map<unknown>>('blocks');
  const visit = (item: unknown) => {
    if (item instanceof Y.Map || item instanceof Y.Array) {
      item.forEach(visit);
    } else if (item instanceof Y.Text) {
      let at = 0;
      for (const run of item.toDelta()) {
        const ref = run.attributes?.reference;
        const length = typeof run.insert === 'string' ? run.insert.length : 1;
        if (ref?.pageId) {
          const linked = all.find(p => p.id === ref.pageId);
          if (linked)
            item.format(at, length, {
              reference: remap(ref, ids, linked.blocks),
            });
        }
        at += length;
      }
    }
  };
  for (const [from, to] of page.blocks) {
    const row = blocks.get(to);
    const original = page.source.blocks.get(from);
    if (!row || !original) throw unavailableTransfer();
    if (typeof original.props.pageId === 'string') {
      const target = original.props.pageId;
      const linked = all.find(p => p.source.snapshot.meta.id === target);
      row.set('prop:pageId', ids.get(target) ?? target);
      const params = original.props.params;
      if (params && linked)
        row.set('prop:params', remap(params, ids, linked.blocks));
    }
    visit(row);
  }
  if (linkCanvas(page.content).length) throw unavailableTransfer();
  prepareReplacement(page.content);
}

export async function planImport(
  data: DataContext,
  access: TransferAccess,
  file: File,
  /** A cross-workspace copy also holds the independent source review. */
  cross?: {
    authorizeBoth: () => Promise<void>;
    validateSource: () => void;
    publishing?: () => void;
  }
) {
  const { workspace, signal } = access;
  const core = await readyServices(data, workspace, signal);
  const { pages, files, warnings } = await unpack(access, file);
  await access.authorize();
  const ids = new Map([...pages.keys()].map(id => [id, core.newId()]));
  const staged: PreparedPage[] = [];
  const dispose = () => staged.forEach(page => page.content.dispose());
  try {
    const tools = await abortable(signal, core.converter());
    const source = { ...tools.source(() => false), readFile: async () => null };
    const verifiedFiles = new Map([...files].map(([key, blob]) => [blob, key]));
    for (const [old, page] of pages) {
      const id = ids.get(old);
      if (!id) throw invalidArchive();
      const raw = structuredClone(page.snapshot);
      const update = (block: typeof raw.blocks) => {
        block.props = remap(block.props, ids) as Record<string, unknown>;
        block.children.forEach(update);
      };
      update(raw.blocks);
      const content = await tools.readContent(
        source,
        {
          format: 'snapshot',
          text: JSON.stringify(raw),
          signal,
          assets: [...page.files].map(key => {
            const blob = files.get(key);
            if (!blob) throw invalidArchive();
            return { path: 'assets/' + key + '.bin', blob };
          }),
        },
        verifiedFiles
      );
      // The archive owns one copy of each file until the approved save.
      content.files.clear();
      const blocks = new Map(
        [...content.origins].map(([to, from]) => [from, to])
      );
      staged.push({ id, source: page, content, blocks });
      access.check();
      if (content.warnings.length || blocks.size !== page.blocks.size)
        throw unavailableTransfer();
    }
    for (const page of staged) relink(page, staged, ids);
    const docIds = staged.map(({ id }) => id);
    const ensureNew = () => {
      access.check();
      if (
        new Set(docIds).size !== docIds.length ||
        docIds.some(id => workspace.docCollection.docs.has(id))
      )
        throw new PluginError('conflict', 'The destination already exists');
    };
    ensureNew();
    return {
      proposal: {
        kind: 'native-import' as const,
        name: file.name,
        pages: staged.map(({ id, content }) => ({ id, title: content.title })),
        files: files.size,
        warnings,
      },
      async storeFiles() {
        for (const [key, file] of files) {
          ensureNew();
          const prior = await abortable(signal, workspace.engine.blob.get(key));
          if (prior) {
            if ((await sha(Uint8Array.from(prior.data).buffer)) !== key)
              throw invalidArchive();
            continue;
          }
          const data = new Uint8Array(
            await abortable(signal, file.arrayBuffer())
          );
          if (cross) await cross.authorizeBoth();
          else await access.authorize();
          ensureNew();
          access.authorized();
          cross?.validateSource();
          await abortable(
            signal,
            stored(workspace.engine.blob.set({ key, data, mime: file.type }))
          );
        }
      },
      async commit() {
        ensureNew();
        access.authorized();
        const catalogue = workspace.docCollection.docs;
        const created: string[] = [];
        const hold = core.hold();
        const detach = access.binding.attribute(docIds, data.id);
        try {
          // No waits between verification and publication. Only new IDs
          // reserved by this reviewed request are ever rolled back.
          for (const page of staged) {
            access.authorized();
            cross?.validateSource();
            if (catalogue.has(page.id))
              throw new PluginError('conflict', 'Note ID already in use');
            created.push(page.id);
            cross?.publishing?.();
            core.create(page.id, {
              title: page.content.title,
              blocks: [],
              content: page.content,
            });
            // The native create path replaces children only. Restore records
            // and retained file references on the actual new page root.
            const original = page.source.snapshot.blocks;
            if (original.pluginData !== undefined) {
              const doc = catalogue.get(page.id)?.spaceDoc;
              if (!doc) throw unavailableTransfer();
              const roots = [...doc.getMap<Y.Map<unknown>>('blocks')].filter(
                ([, block]) => block.get('sys:flavour') === 'affine:page'
              );
              if (roots.length !== 1) throw unavailableTransfer();
              doc.transact(
                () => restoreBlockData(doc, roots[0][0], original),
                data.id
              );
            }
          }
        } catch (error) {
          await Promise.allSettled(created.map(id => core.discard(id)));
          hold();
          throw error;
        } finally {
          detach();
        }
        await whenSaved(data, workspace, docIds, hold);
        return { status: 'imported' as const, docIds, warnings };
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
