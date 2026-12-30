import type * as Y from 'yjs';

import {
  anchorBlock,
  anchorBlocks,
  anchorId,
  anchorRecord,
  type AnchorTransfer,
  anchorTransfer,
  anchorValue,
  attachPoint,
  locatePoint,
  maxAnchors,
  maxText,
  storedAnchor,
  textOf,
} from './anchors-codec';
import type { Json } from './json';

/** One Yjs root per plugin and carrier. The reserved suffix cannot occur in
 * an extension ID. A transfer carries positional data independently of a
 * plugin's arbitrary record keys. */
const suffix = '$anchors';
export const anchorRoot = (namespace: string, block: string) =>
  namespace + suffix + ':' + block;
export const anchorKey = (namespace: string, index = 0) =>
  namespace + suffix + (index ? ':' + index : '');
export function isAnchorKey(owner: string, key: string) {
  const rest = key.slice(anchorKey(owner).length);
  return (
    key.startsWith(anchorKey(owner)) &&
    (!rest || /^:[1-9][0-9]{0,8}$/.test(rest))
  );
}
/** Merges can put many individually valid sets on one carrier. Split the
 * portable representation into bounded pages, preserving every entry. */
export function* portableAnchors(
  doc: Y.Doc,
  namespace: string,
  id: string,
  elements?: object
) {
  const all = saveAnchors(doc, namespace, id, elements);
  if (!all) return;
  let index = 0,
    count = 0;
  let batch: Record<string, Json> = {};
  for (const [key, value] of Object.entries(all)) {
    if (count === maxAnchors) {
      yield [anchorKey(namespace, index++), batch] as const;
      count = 0;
      batch = {};
    }
    batch[key] = value;
    count++;
  }
  if (count) yield [anchorKey(namespace, index), batch] as const;
}
export function anchorNamespace(root: string) {
  const key = root.split(':', 2).join(':');
  return key.startsWith('ext:') && key.endsWith(suffix)
    ? key.slice(0, -suffix.length)
    : undefined;
}
const uncertain = () => ({ v: 1, point: { kind: 'ambiguous' } }) as const;

/** Flatten relative positions against the source before serializing. A
 * destination Y.Doc has unrelated clocks, including after a staging copy. */
function portable(
  doc: Y.Doc,
  block: Y.Map<unknown>,
  id: string,
  raw: unknown
): AnchorTransfer | undefined {
  const result = storedAnchor.safeParse(raw);
  if (!result.success) return;
  const point = result.data.point;
  const location = locatePoint(doc, block, id, result.data);
  if (location.status === 'deleted') return;
  if (!('target' in location) || point.kind === 'ambiguous') return uncertain();
  if (point.kind === 'region') {
    const { elementId, ratio } = point;
    return {
      v: 1,
      point: { kind: 'region', ...(elementId ? { elementId } : {}), ratio },
    };
  }
  if (location.target.kind === 'text') {
    const { offset, length } = location.target;
    const size = textOf(block)?.length;
    if (!size) return uncertain();
    return {
      v: 1,
      point: { kind: 'text', offset, length, size },
    };
  }
  return { v: 1, point: { kind: 'block' } };
}

export function saveAnchors(
  doc: Y.Doc,
  namespace: string,
  id: string,
  elements?: object
) {
  const name = anchorRoot(namespace, id);
  if (!doc.share.has(name)) return;
  const block = anchorBlocks(doc).get(id);
  if (!block) return;
  const map = doc.getMap(name);
  if (!map.size) return;
  const entries: Record<string, Json> = {};
  for (const [key, value] of map) {
    if (!anchorId.safeParse(key).success) continue;
    const token = portable(doc, block, id, value);
    // A drag may export only selected surface shapes. Omit metadata about
    // every region whose native shape is absent from that snapshot.
    if (
      elements &&
      token?.point.kind === 'region' &&
      token.point.elementId &&
      !Object.hasOwn(elements, token.point.elementId)
    )
      continue;
    if (token) entries[key] = token as Json;
  }
  return Object.keys(entries).length ? entries : undefined;
}

function transplant(
  source: Y.Map<unknown>,
  target: Y.Map<unknown>,
  value: AnchorTransfer
): AnchorTransfer {
  if (value.point.kind !== 'text') return value;
  const before = textOf(source),
    after = textOf(target);
  if (!before || !after || before.length > maxText || after.length > maxText)
    return uncertain();
  const old = before.toString(),
    next = after.toString();
  if (old === next) return value;
  // A native join appends/prepends the old line. Do not guess its offset
  // when the same text occurs more than once.
  const start = next.indexOf(old);
  if (start < 0 || start !== next.lastIndexOf(old)) return uncertain();
  return {
    v: 1,
    point: {
      ...value.point,
      offset: value.point.offset + start,
      size: next.length,
    },
  };
}

/** A Markdown edit can rebuild a line with different text of the same
 * length. Never let a former offset select that unrelated replacement. */
function matchesSnapshot(block: Y.Map<unknown>, snapshot: object) {
  const delta = (snapshot as { props?: { text?: { delta?: unknown } } }).props
    ?.text?.delta;
  const target = textOf(block);
  if (
    !target ||
    target.length > maxText ||
    !Array.isArray(delta) ||
    delta.length > maxText
  )
    return false;
  const current = target.toString();
  let at = 0;
  for (const part of delta) {
    const insert: unknown = part?.insert;
    if (typeof insert !== 'string' || !current.startsWith(insert, at))
      return false;
    at += insert.length;
  }
  return at === current.length;
}

/** Validate untrusted values before interacting with any Yjs item. A valid
 * but unplaceable annotation survives, with no manufactured range. */
export function restoreAnchors(
  doc: Y.Doc,
  namespace: string,
  id: string,
  input: unknown,
  source?: Y.Map<unknown>,
  snapshot?: object
) {
  if (
    !anchorBlock.safeParse(id).success ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input)
  )
    return;
  const keys = Object.keys(input);
  // Native in-memory moves already have validated data. An external
  // snapshot must carry bounded pages and has its own total size budget.
  if (snapshot && keys.length > maxAnchors * 4) return;
  const block = anchorBlocks(doc).get(id);
  if (!block) return;
  const sameText = !snapshot || matchesSnapshot(block, snapshot);
  for (const key of keys) {
    if (!anchorId.safeParse(key).success) continue;
    const parsed = anchorTransfer.safeParse(
      (input as Record<string, unknown>)[key]
    );
    if (!parsed.success) continue;
    const value = source ? transplant(source, block, parsed.data) : parsed.data;
    const target = doc.getMap(anchorRoot(namespace, id));
    let point;
    try {
      point =
        target.has(key) || (value.point.kind === 'text' && !sameText)
          ? uncertain().point
          : attachPoint(block, id, value.point);
    } catch {
      point = uncertain().point;
    }
    target.set(key, anchorRecord(anchorValue(block, null, point)));
  }
}

export function copyAnchors(
  doc: Y.Doc,
  namespace: string,
  from: string,
  to: string
) {
  if (from === to) return;
  const data = saveAnchors(doc, namespace, from);
  if (data)
    restoreAnchors(doc, namespace, to, data, anchorBlocks(doc).get(from));
}
