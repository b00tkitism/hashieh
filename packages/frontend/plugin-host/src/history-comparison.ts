import type { HistoryContent } from '@affine/realtime';
import * as Y from 'yjs';

import { stale } from './confirmed-change';
import { PluginError } from './errors';
import { digest } from './resource';

const maxBytes = 8 * 1024 * 1024;
const maxBlocks = 10000;
const excerpt = 4096;
const limit = () => new PluginError('limit', 'Revision too large to compare');
const unavailable = () =>
  new PluginError('unavailable', 'Cannot read this revision');

export function snapshotBytes(value: unknown) {
  if (typeof value !== 'string' || !value) throw unavailable();
  if (value.length > 4 * Math.ceil(maxBytes / 3)) throw limit();
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    throw unavailable();
  }
  if (binary.length > maxBytes) throw limit();
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

type Block = {
  flavour: string;
  text: string;
  truncated: boolean;
  parentId: string | null;
  index: number | null;
};
type Item = {
  blockId: string;
  kind: 'added' | 'removed' | 'changed' | 'moved';
  previous: Block | null;
  current: Block | null;
};

/** Compare block values, including formatting, without returning internal
 * properties, editor data types, attachment references or other record roots. */
function comparisonKey() {
  let remaining = 250000;
  function canonical(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 32) throw limit();
    const next = (item: unknown) => canonical(item, depth + 1);
    if (value instanceof Y.Text) return ['text', next(value.toDelta())];
    if (value instanceof Y.Map)
      return [
        'map',
        Array.from(value.keys())
          .sort()
          .map(key => [key, next(value.get(key))]),
      ];
    if (value instanceof Y.Array) return ['list', next(value.toArray())];
    if (value instanceof Uint8Array) return ['bytes', Array.from(value, next)];
    if (value instanceof Y.AbstractType) return ['xml', next(value.toJSON())];
    if (value instanceof Y.Doc) return ['doc', value.guid];
    if (Array.isArray(value)) return ['array', value.map(next)];
    if (value && typeof value === 'object')
      return [
        'object',
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, v]) => [key, next(v)]),
      ];
    return value;
  }
  return (block: Y.Map<unknown>) =>
    JSON.stringify(
      Array.from(block.keys())
        .filter(key => key !== 'sys:children')
        .sort()
        .map(key => [key, canonical(block.get(key), 0)])
    );
}

async function project(data: string | null, signal: AbortSignal) {
  signal.throwIfAborted();
  const doc = new Y.Doc();
  const key = comparisonKey();
  const result = new Map<string, { block: Block; value: string }>();
  const parents = new Map<string, { parentId: string; index: number }>();
  try {
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    Y.applyUpdate(doc, snapshotBytes(data));
    if (!blocks.size || doc.store.pendingStructs || doc.store.pendingDs)
      throw unavailable();
    if (blocks.size > maxBlocks) throw limit();
    let deadline = performance.now() + 12;
    let budget = 32 * 1024 * 1024;
    for (const [id, block] of blocks) {
      if (performance.now() > deadline) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        signal.throwIfAborted();
        deadline = performance.now() + 12;
      }
      if (!(block instanceof Y.Map) || id.length > 512 || !id)
        throw unavailable();
      const flavour = block.get('sys:flavour');
      if (typeof flavour !== 'string' || !flavour || flavour.length > 512)
        throw unavailable();
      const children = block.get('sys:children');
      const items =
        children instanceof Y.Array ? children.toArray() : (children ?? []);
      if (!Array.isArray(items)) throw unavailable();
      if (items.length > maxBlocks) throw limit();
      items.forEach((child: unknown, index: number) => {
        if (typeof child !== 'string' || parents.has(child))
          throw unavailable();
        parents.set(child, { parentId: id, index });
      });
      const raw = block.get('prop:text') ?? block.get('prop:title');
      const text =
        raw instanceof Y.Text
          ? raw.toString()
          : typeof raw === 'string'
            ? raw
            : '';
      const value = key(block);
      budget -= value.length;
      if (budget < 0) throw limit();
      const end =
        text.length > excerpt && /[\uD800-\uDBFF]/.test(text[excerpt - 1])
          ? excerpt - 1
          : excerpt;
      result.set(id, {
        value,
        block: {
          flavour,
          text: text.slice(0, end),
          truncated: text.length > excerpt,
          parentId: null,
          index: null,
        },
      });
    }
    for (const [id, position] of parents) {
      const entry = result.get(id);
      if (entry) Object.assign(entry.block, position);
    }
    return result;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PluginError) throw error;
    throw unavailable();
  } finally {
    doc.destroy();
  }
}

export function checkCursor(after: unknown) {
  if (
    after !== undefined &&
    (typeof after !== 'string' || !/^\d{1,5}\.[a-f0-9]{64}$/.test(after))
  )
    throw new PluginError('invalid', 'Expected a history comparison cursor');
}

export async function compareBlocks(
  data: HistoryContent,
  after: string | undefined,
  size: number,
  signal: AbortSignal
) {
  // Stateless cursors bind successive pages to both versions and the same
  // reader. They never authorize a read or keep any history in a cache.
  const signature = await digest(
    new TextEncoder().encode(
      JSON.stringify([
        data.workspaceId,
        data.docId,
        data.accountId,
        data.permissionGeneration,
        data.selected.timestamp,
        data.selected.version,
        data.updatedAt,
      ])
    )
  );
  if (after && after.split('.')[1] !== signature) throw stale();
  const offset = after ? Number(after.split('.')[0]) : 0;
  const before = await project(data.snapshot, signal);
  const now = await project(data.current, signal);
  const ids = new Set([...before.keys(), ...now.keys()]);
  const items: Item[] = [];
  let total = 0;
  for (const blockId of Array.from(ids).sort()) {
    const older = before.get(blockId);
    const newer = now.get(blockId);
    const previous = older?.block ?? null;
    const current = newer?.block ?? null;
    const moved =
      previous?.parentId !== current?.parentId ||
      previous?.index !== current?.index;
    if (!moved && older?.value === newer?.value) continue;
    if (total++ < offset || items.length >= size) continue;
    const kind = !older
      ? 'added'
      : !newer
        ? 'removed'
        : older.value !== newer.value
          ? 'changed'
          : 'moved';
    items.push({ blockId, kind, previous, current });
  }
  if (after && offset >= total) throw stale();
  signal.throwIfAborted();
  const end = offset + items.length;
  return {
    updatedAt: data.updatedAt,
    items,
    total,
    ...(end < total ? { nextAfter: end + '.' + signature } : {}),
  };
}
