import type * as Y from 'yjs';
import { z } from 'zod';

import type { AccessContext } from './access-session';
import {
  anchorBlock,
  anchorId,
  anchorLimit,
  type AnchorPlace,
  anchorRecord,
  type AnchorTarget,
  anchorTarget,
  anchorValue,
  attachPoint,
  graphic,
  invalidAnchor,
  locatePoint,
  maxAnchors,
  maxText,
  storedAnchor,
  textOf,
} from './anchors-codec';
import { anchorRoot } from './anchors-transfer';
import { BlockTree } from './block-tree';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { stableText } from './json';
import { type NativePage, nativePage } from './native-page';
import { scopeData } from './transactions';
import type { WorkspaceInfo } from './workspace';

const signal = z.instanceof(AbortSignal).optional();
const creation = z
  .object({
    signal,
    id: anchorId.optional(),
    expectedText: z.string().min(1).max(maxText).optional(),
  })
  .strict();
const lookup = z.object({ signal, blockId: anchorBlock.optional() }).strict();
type ResolveResult =
  | { status: 'attached' | 'moved'; blockId: string; target: AnchorTarget }
  | { status: 'ambiguous'; candidates: string[] }
  | { status: 'deleted' };
const stale = () => new PluginError('stale', 'Anchor target changed');
const conflict = () =>
  new PluginError('conflict', 'Anchor has more than one possible target');
type Slot = { blockId: string; map: Y.Map<unknown> };

/** An orphan has no location. Multiple parents, cycles, and a repeated
 * child within one parent are not a unique position. */
function place(
  page: NativePage,
  blockId: string
): AnchorPlace | null | undefined {
  const { api } = page;
  const tree = BlockTree.of(api.blocks);
  const root = tree.page;
  if (!root || blockId === root || !api.blocks.has(blockId)) return;
  let child = blockId;
  const seen = new Set<string>();
  const path: number[] = [];
  let result: AnchorPlace | undefined;
  while (child !== root) {
    if (seen.has(child)) return null;
    if (seen.size >= 256) throw anchorLimit();
    seen.add(child);
    const parents = tree.parentsOf(child);
    if (!parents.length) return;
    if (parents.length !== 1) return null;
    const [parent] = parents;
    if (!anchorBlock.safeParse(parent).success) return null;
    const ids = api.children(parent);
    if (ids.length > 65536) throw anchorLimit();
    const index = ids.indexOf(child);
    if (index < 0 || ids.lastIndexOf(child) !== index) return null;
    result ??= { parent, index };
    path.push(index);
    child = parent;
  }
  // Also notice a move of an ancestor while this block keeps its parent.
  if (result) result.path = path.join('.');
  return result;
}

function carrier(page: NativePage, target: AnchorTarget) {
  if (target.kind !== 'region') return target.blockId;
  const { api } = page;
  const { elementId } = target;
  const tree = BlockTree.of(api.blocks);
  const root = tree.page;
  if (!root) throw invalidAnchor();
  const ids = api.children(root).filter(id => {
    const block = api.blocks.get(id);
    return !!block && !!graphic(block, elementId);
  });
  const native = api.blocks.get(elementId);
  if (
    native &&
    (native.get('sys:flavour') === 'affine:note' || api.onSurface(elementId))
  )
    ids.push(elementId);
  if (ids.length > 1) throw conflict();
  if (!ids.length) throw invalidAnchor();
  return parse(anchorBlock, ids[0]);
}

function capture(page: NativePage, target: AnchorTarget, expected?: string) {
  const blockId = carrier(page, target);
  const address = place(page, blockId);
  if (address === null) throw conflict();
  if (!address) throw new PluginError('not_found', 'Anchor target unavailable');
  const block = page.api.get(blockId);
  const point = attachPoint(block, blockId, target);
  // A concurrent replacement in the middle can retain both endpoint IDs
  // and the same length. Keep the text in memory only until final approval.
  const selected =
    target.kind === 'text'
      ? textOf(block)
          ?.toString()
          .slice(target.offset, target.offset + target.length)
      : undefined;
  if (expected !== undefined) {
    if (target.kind !== 'text') throw invalidAnchor();
    if (selected !== expected) throw stale();
  }
  return { blockId, selected, record: anchorValue(block, address, point) };
}

/** Search the dedicated roots of this one authorized document only. Most
 * lookups can give a carrier from an earlier resolution or transfer. */
function slots(
  doc: Y.Doc,
  namespace: string,
  id: string,
  blockId?: string
): Slot[] {
  const found: Slot[] = [];
  const prefix = anchorRoot(namespace, '');
  const names = blockId ? [prefix + blockId] : doc.share.keys();
  if (!blockId && doc.share.size > 65536) throw anchorLimit();
  for (const name of names) {
    if (!name.startsWith(prefix) || !doc.share.has(name)) continue;
    const owner = name.slice(prefix.length);
    if (!anchorBlock.safeParse(owner).success) continue;
    const map = doc.getMap(name);
    if (!map.has(id)) continue;
    if (found.length >= maxAnchors) throw anchorLimit();
    found.push({ blockId: owner, map });
  }
  return found;
}

function resolve(page: NativePage, id: string, entries: Slot[]): ResolveResult {
  const doc = page.note.body;
  const possible: string[] = [];
  let result: ResolveResult | undefined;
  for (const { blockId, map } of entries) {
    const address = place(page, blockId);
    if (address === undefined) continue;
    const record = storedAnchor.safeParse(map.get(id));
    if (!address || !record.success) {
      possible.push(blockId);
      continue;
    }
    const point = locatePoint(doc, page.api.get(blockId), blockId, record.data);
    if (point.status === 'deleted') continue;
    possible.push(blockId);
    if ('target' in point) {
      const home = record.data.home;
      const moved =
        point.status === 'moved' ||
        !home ||
        home.parent !== address.parent ||
        home.index !== address.index ||
        (home.path !== undefined && home.path !== address.path);
      result = {
        status: moved ? 'moved' : 'attached',
        blockId,
        target: point.target,
      };
    }
  }
  if (!possible.length) return { status: 'deleted' };
  if (possible.length === 1 && result) return result;
  return { status: 'ambiguous', candidates: possible.sort() };
}

export function anchorsAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote
) {
  const withPage = nativePage(data, context, get);
  const namespace = 'ext:' + data.id;
  function bounded(page: NativePage) {
    page.validate([], false);
    if (page.api.blocks.size > 65536) throw anchorLimit();
  }
  return {
    async create(
      ws: WorkspaceInfo,
      docId: string,
      input: AnchorTarget,
      options: z.infer<typeof creation> = {}
    ): Promise<string> {
      const target = parse(anchorTarget, input);
      const {
        signal,
        id = crypto.randomUUID(),
        expectedText,
      } = parse(creation, options);
      return await withPage(
        ws,
        docId,
        { signal },
        'anchors.write',
        async page => {
          bounded(page);
          const doc = page.note.body;
          const before = capture(page, target, expectedText);
          await page.authorize([], true);
          page.doc.transact(() => {
            page.validate([], true);
            const now = capture(page, target, expectedText);
            if (stableText(now) !== stableText(before)) throw stale();
            if (slots(doc, namespace, id).length) throw conflict();
            const map = doc.getMap(anchorRoot(namespace, now.blockId));
            if (map.size >= maxAnchors) throw anchorLimit();
            scopeData(doc);
            map.set(id, anchorRecord(now.record));
          });
          await whenSaved(data, page.session.workspace, [docId]);
          page.validate([], false);
          return id;
        }
      );
    },
    async resolve(
      ws: WorkspaceInfo,
      docId: string,
      key: string,
      options: z.infer<typeof lookup> = {}
    ): Promise<ResolveResult> {
      const id = parse(anchorId, key);
      const { signal, blockId } = parse(lookup, options);
      return await withPage(
        ws,
        docId,
        { signal },
        'anchors.read',
        async page => {
          await page.authorize([], false);
          bounded(page);
          return resolve(
            page,
            id,
            slots(page.note.body, namespace, id, blockId)
          );
        }
      );
    },
    async remove(
      ws: WorkspaceInfo,
      docId: string,
      key: string,
      options: z.infer<typeof lookup> = {}
    ): Promise<boolean> {
      const id = parse(anchorId, key);
      const { signal, blockId } = parse(lookup, options);
      return await withPage(
        ws,
        docId,
        { signal },
        'anchors.write',
        async page => {
          bounded(page);
          const doc = page.note.body;
          const before = slots(doc, namespace, id, blockId);
          if (before.length > 1) throw conflict();
          const item = before[0]?.map._map.get(id);
          await page.authorize([], true);
          if (!item) return false;
          page.doc.transact(() => {
            page.validate([], true);
            const now = slots(doc, namespace, id, blockId);
            if (now.length !== 1 || now[0].map._map.get(id) !== item)
              throw stale();
            scopeData(doc);
            now[0].map.delete(id);
          });
          await whenSaved(data, page.session.workspace, [docId]);
          page.validate([], false);
          return true;
        }
      );
    },
  };
}
