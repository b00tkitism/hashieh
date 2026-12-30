import type * as Y from 'yjs';

import { type AccessContext, denied } from './access-session';
import { anchorTransfer, attachPoint, textOf } from './anchors-codec';
import { anchorRoot, restoreAnchors, saveAnchors } from './anchors-transfer';
import { BlockTree } from './block-tree';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { type Json, stableText } from './json';
import { awaitTables } from './lifetime';
import { type NativePage, nativePage } from './native-page';
import type { BulkScope } from './record-bulk-scope';
import { digest } from './resource';
import { textEntries, textRoot } from './shared-text';
import {
  staleStorage,
  type StorageBuffer,
  storageLimit,
  type StoredNotes,
} from './storage-archives-format';

export type Pages = Map<string, NativePage>;

export async function watchNotes(
  scope: BulkScope,
  ids: string[],
  stops: (() => void)[]
) {
  const { core, request } = scope.session;
  if (core.local) return;
  await Promise.all(
    ids.map(id =>
      request(
        async () =>
          new Promise<void>(ready => {
            stops.push(
              core.access.watchDocumentAccess(
                id,
                scope.revoke,
                scope.revoke,
                scope.revoke,
                false,
                ready
              )
            );
          })
      )
    )
  );
}

export function storagePages(
  data: DataContext,
  access: AccessContext,
  get: GetNote,
  scope: BulkScope,
  notes: string[],
  write: boolean
) {
  const run = nativePage(data, access, get);
  const { workspace, signal, core } = scope.session;
  const ws = { id: workspace.id };
  return async function withPages<T>(
    work: (pages: Pages, authorize: () => Promise<void>) => Promise<T>
  ) {
    const pages = new Map<string, NativePage>();
    const authorize = async () => {
      await Promise.all(
        [...pages].map(async ([id, page]) => {
          await page.authorize([], write);
          if (!write && !core.local) {
            const canCopy = await page.session.request(async () =>
              data.binding.permission?.(workspace, 'Doc_Copy', id, 'fresh')
            );
            if (canCopy !== true) throw denied();
          }
        })
      );
      for (const page of pages.values()) page.validate([], write);
      scope.check();
    };
    const next = async (position: number): Promise<T> => {
      scope.check();
      if (position === notes.length) {
        await authorize();
        return work(pages, authorize);
      }
      const id = notes[position];
      return run(
        ws,
        id,
        { signal },
        write ? 'anchors.write' : 'anchors.read',
        async page => {
          // An offline cache may not yet include another device's changes.
          if (!core.local) {
            const doc = workspace.engine.doc;
            const waitForSynced = doc.waitForSynced?.bind(doc);
            if (!waitForSynced)
              throw new PluginError(
                'unavailable',
                'Wait for the note to finish syncing'
              );
            await awaitTables(signal, pending =>
              waitForSynced(id, pending, { delivered: true })
            );
          }
          pages.set(id, page);
          return next(position + 1);
        }
      );
    };
    return next(0);
  };
}

function target(page: NativePage, id: string) {
  const { api } = page;
  const blocks = api.blocks;
  const block = blocks.get(id);
  if (!block || (BlockTree.of(blocks).page !== id && !api.isReachable(id)))
    throw new PluginError(
      'not_found',
      'Restore the original notes and blocks before their extension data'
    );
  return block;
}

export function assertBlock(page: NativePage | undefined, id: string) {
  if (!page) throw denied();
  target(page, id);
}

function fingerprint(block: Y.Map<unknown>) {
  const text = textOf(block);
  if (!text || text.length > 65536) throw staleStorage();
  return digest(new TextEncoder().encode(text.toString()));
}

function entries<T>(data: Record<string, T>) {
  return Object.entries(data).map(([key, value]) => ({ key, value }));
}

/** Only extension roots on live blocks. Neither page text nor the native
 * block snapshot is included. Bind portable offsets to the same text. */
export async function collectNotes(
  owner: string,
  scope: BulkScope,
  pages: Pages,
  buffer: StorageBuffer
) {
  const section: StoredNotes = { section: 'documents', items: [] };
  const namespace = 'ext:' + owner;
  for (const [doc, page] of pages) {
    const body = page.note.body;
    if (page.api.blocks.size > 16384 || body.share.size > 65536)
      throw storageLimit();
    let count = 0;
    for (const [block] of page.api.blocks) {
      if (++count % 128 === 0) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        scope.check();
      }
      const records = entries(page.doc.records(block).entries());
      const texts = entries(textEntries(body, block, owner));
      const anchors = Object.entries(
        saveAnchors(body, namespace, block) ?? {}
      ).map(([id, value]) => ({ id, value: anchorTransfer.parse(value) }));
      if (!records.length && !texts.length && !anchors.length) continue;
      const native = target(page, block);
      const textDigest = anchors.some(a => a.value.point.kind === 'text')
        ? await fingerprint(native)
        : undefined;
      const item = { doc, block, records, texts, anchors, textDigest };
      buffer.measure(item);
      section.items.push(item);
      if (section.items.length > 4096) throw storageLimit();
    }
  }
  return section;
}

/** Preflight every selected note before the first transaction. A reentrant
 * event in an earlier note cannot insert a conflicting key in a later one. */
export async function compareNotes(
  owner: string,
  scope: BulkScope,
  pages: Pages,
  section: StoredNotes
) {
  const namespace = 'ext:' + owner;
  const changes = new Map<NativePage, (() => void)[]>();
  const touched = new Set<NativePage>();
  const remove: (() => void)[] = [];
  const keys: string[] = [];
  let unchanged = 0,
    conflicts = 0;
  try {
    for (const [doc, page] of pages) {
      const body = page.note.body;
      const changed = () => touched.add(page);
      body.on('update', changed);
      remove.push(() => body.off('update', changed));
      const known = new Set<string>();
      if (body.share.size > 65536) throw storageLimit();
      for (const name of body.share.keys()) {
        if (name.startsWith(anchorRoot(namespace, ''))) {
          for (const id of body.getMap(name).keys()) {
            known.add(id);
            if (known.size > 65536) throw storageLimit();
          }
        }
      }
      const writes: (() => void)[] = [];
      for (const item of section.items) {
        if (item.doc !== doc) continue;
        scope.check();
        const { block } = item;
        const native = target(page, block);
        if (item.textDigest && (await fingerprint(native)) !== item.textDigest)
          throw new PluginError(
            'conflict',
            'The text of an anchored block has changed'
          );
        const records = page.doc.records(block);
        const insert = (kind: string, key: string, action: () => void) => {
          keys.push(JSON.stringify([doc, block, kind, key]));
          writes.push(action);
        };
        for (const { key, value } of item.records) {
          const current = records.get(key);
          if (current === undefined)
            insert('record', key, () => records.set(key, value));
          else if (stableText(current) === stableText(value)) unchanged++;
          else conflicts++;
        }
        for (const { key, value } of item.texts) {
          textRoot(owner, block, key);
          const text = page.doc.sharedText(block, key);
          if (!text.value) insert('text', key, () => text.set(value));
          else if (text.value === value) unchanged++;
          else conflicts++;
        }
        const anchors = saveAnchors(body, namespace, block);
        const adding: Record<string, Json> = {};
        for (const { id, value } of item.anchors) {
          if (known.has(id)) {
            if (stableText(anchors?.[id]) === stableText(value)) unchanged++;
            else conflicts++;
          } else {
            attachPoint(native, block, value.point);
            adding[id] = value;
            keys.push(JSON.stringify([doc, block, 'anchor', id]));
          }
        }
        if (Object.keys(adding).length)
          writes.push(() => restoreAnchors(body, namespace, block, adding));
      }
      if (writes.length) changes.set(page, writes);
    }
    const token = JSON.stringify(keys);
    if (touched.size) throw staleStorage();
    return {
      conflicts,
      unchanged,
      token,
      commit() {
        for (const [page, writes] of changes) {
          scope.check();
          page.validate([], true);
          if (touched.has(page)) throw staleStorage();
          page.doc.transact(() => writes.forEach(write => write()));
        }
      },
      detach: () => remove.forEach(stop => stop()),
    };
  } catch (error) {
    remove.forEach(stop => stop());
    throw error;
  }
}
