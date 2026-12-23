import * as Y from 'yjs';

import { blockInNote } from './canvas-custom';
import type { CanvasSource } from './canvas-model';
import { type Cause, causeOf } from './observe';

export type ElementsChange = Cause & {
  added: string[];
  changed: string[];
  removed: string[];
  /** The plugin that listens made the change. */
  self: boolean;
};
type Change = 'added' | 'changed' | 'removed';
type Batch = { cause: Cause; changes: Map<string, Change> };

// What decides where an element is, and with it the routes of its connectors
// and the size of its group.
const geometry = new Set([
  'xywh',
  'rotate',
  'shapeType',
  'points',
  'lineWidth',
  'source',
  'target',
  'mode',
  'children',
  'hidden',
  'prop:xywh',
  'prop:rotate',
]);

/** Run once before the next frame, or soon in a tab that draws none. */
export function nextFrame(run: () => void) {
  let frame = 0;
  const once = () => {
    cancel();
    run();
  };
  const timer = setTimeout(once, 100);
  if (typeof requestAnimationFrame === 'function') {
    frame = requestAnimationFrame(once);
  }
  const cancel = () => {
    clearTimeout(timer);
    if (frame) {
      cancelAnimationFrame(frame);
    }
  };
  return cancel;
}

/** Where a changed value lies: its keys from the root of the document. */
function pathOf(type: Y.AbstractType<unknown>) {
  const path: (string | null)[] = [];
  let root = type;
  while (root._item) {
    path.unshift(root._item.parentSub);
    root = root._item.parent as Y.AbstractType<unknown>;
  }
  return { root, path };
}

const merged = (before: Change | undefined, now: Change) => {
  if (before === 'added') {
    return now === 'removed' ? undefined : 'added';
  }
  return before === 'removed' && now === 'added' ? 'changed' : now;
};

/**
 * Report which canvas elements change, together for each frame. Changes come
 * from the shared data, so they are the same in every mode and without an
 * editor. While the user drags, only the models of the editor know the new
 * position, so those are followed as well.
 */
export function watchElements(
  doc: Y.Doc,
  source: () => CanvasSource | undefined,
  /** The plugin that listens. */
  id: string,
  notify: (change: ElementsChange) => void,
  /** Calls back when another editor may show the note. */
  onDidChangeEditor?: (fn: () => void) => () => void
) {
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const findSurface = () => {
    for (const [key, block] of blocks) {
      if (block.get('sys:flavour') === 'affine:surface') {
        return key;
      }
    }
    return undefined;
  };
  let surfaceId = findSurface();
  const elements = () => {
    const box = blocks.get(surfaceId ?? '')?.get('prop:elements');
    const value = box instanceof Y.Map ? box.get('value') : undefined;
    return value instanceof Y.Map
      ? (value as Y.Map<Y.Map<unknown>>)
      : undefined;
  };
  const childrenOf = (key?: string) => {
    const list = blocks.get(key ?? '')?.get('sys:children');
    return list instanceof Y.Array ? (list.toArray() as string[]) : [];
  };
  const pageId = () => source()?.doc.root?.id;
  const isNote = (key: string) => {
    const block = blocks.get(key);
    return (
      block?.get('sys:flavour') === 'affine:note' &&
      block.get('prop:displayMode') !== 'doc'
    );
  };
  /** The element that a plugin's block, or the line with its text, makes up. */
  const customNote = (key: string) => {
    const store = source()?.doc;
    const flavour = String(blocks.get(key)?.get('sys:flavour'));
    const line =
      flavour === 'affine:paragraph'
        ? key
        : flavour.startsWith('affine:')
          ? undefined
          : store?.getParent(key)?.id;
    const note = line && store?.getParent(line)?.id;
    return note && blockInNote(blocks, note) ? note : undefined;
  };
  /** The data of each element. One that was deleted and restored has new data. */
  const present = () =>
    new Map([
      ...(elements() ?? []),
      ...[
        ...childrenOf(surfaceId),
        ...childrenOf(pageId()).filter(isNote),
      ].flatMap(key => {
        const block = blocks.get(key);
        return block ? [[key, block] as const] : [];
      }),
    ]);
  let known = present();
  let queue: Batch[] = [];
  let cancel: (() => void) | undefined;
  let stopped = false;

  const flush = () => {
    cancel = undefined;
    const batches = queue;
    queue = [];
    for (const { cause, changes } of batches) {
      const event = {
        added: [] as string[],
        changed: [] as string[],
        removed: [] as string[],
      };
      changes.forEach((change, key) => event[change].push(key));
      if (changes.size && !stopped) {
        const self = cause.source === 'plugin' && cause.origin === id;
        notify({ ...event, ...cause, self });
      }
    }
  };
  const report = (cause: Cause, changes: Iterable<[string, Change]>) => {
    let batch = queue.at(-1);
    if (
      batch?.cause.source !== cause.source ||
      batch.cause.origin !== cause.origin
    ) {
      batch = { cause, changes: new Map() };
      queue.push(batch);
    }
    for (const [key, change] of changes) {
      const next = merged(batch.changes.get(key), change);
      if (next) {
        batch.changes.set(key, next);
      } else {
        batch.changes.delete(key);
      }
    }
    cancel ??= nextFrame(flush);
  };
  /** Connectors follow what they join, and groups what they hold. */
  function follow(moved: Iterable<string>) {
    const surface = source()?.surface as
      | {
          getConnectors(key: string): { id: string }[];
          getGroup(key: string): { id: string; type?: string } | null;
        }
      | null
      | undefined;
    const found = new Set(moved);
    if (surface) {
      for (const key of found) {
        surface.getConnectors(key).forEach(edge => found.add(edge.id));
        const group = surface.getGroup(key);
        // Frames keep their size.
        if (group && elements()?.has(group.id)) {
          found.add(group.id);
        }
      }
    }
    return found;
  }

  const committed = (transaction: Y.Transaction) => {
    const touched = new Set<string>();
    const moved = new Set<string>();
    let relisted = false;
    for (const [type, keys] of transaction.changed) {
      const { root, path } = pathOf(type as Y.AbstractType<unknown>);
      if (!Object.is(root, blocks)) {
        continue;
      }
      if (!path.length) {
        relisted = true;
        continue;
      }
      const [block, field, , element] = path;
      const inSurface = block === surfaceId && field === 'prop:elements';
      if (inSurface && element === undefined) {
        relisted = true;
        continue;
      }
      if (path.includes('sys:children') || keys.has('prop:displayMode')) {
        relisted = true;
      }
      const key = inSurface ? element : block;
      if (key && key !== surfaceId) {
        touched.add(key);
        if (!inSurface && !known.has(key)) {
          const note = customNote(key);
          if (note) {
            touched.add(note);
          }
        }
        const field = path[inSurface ? 4 : 1];
        if (
          field
            ? geometry.has(field)
            : [...keys].some(k => geometry.has(k ?? ''))
        ) {
          moved.add(key);
        }
      }
    }
    if (!relisted && !touched.size) {
      return;
    }
    const changes = new Map<string, Change>();
    if (relisted) {
      surfaceId ??= findSurface();
      const next = present();
      for (const [key, data] of next) {
        if (known.get(key) !== data) {
          // A deletion and its Undo can arrive in one transaction.
          changes.set(key, known.has(key) ? 'changed' : 'added');
          moved.add(key);
        }
      }
      for (const key of known.keys()) {
        if (!next.has(key)) {
          changes.set(key, 'removed');
        }
      }
      known = next;
    }
    for (const key of [...touched, ...follow(moved)]) {
      if (known.has(key) && !changes.has(key)) {
        changes.set(key, 'changed');
      }
    }
    if (changes.size) {
      report(causeOf(transaction), changes);
    }
  };

  // Between these two, models announce what the transaction reports anyway.
  let settling = false;
  const started = () => {
    settling = true;
  };
  const ended = (transaction: Y.Transaction) => {
    settling = false;
    committed(transaction);
  };
  doc.on('beforeObserverCalls', started);
  doc.on('afterTransaction', ended);
  const dragged = (key: string, fields: string[]) => {
    if (
      !settling &&
      !doc._transaction &&
      known.has(key) &&
      elements()?.get(key)?.get('type') !== 'connector' &&
      fields.some(field => geometry.has(field))
    ) {
      report(
        { source: 'user' },
        [...follow([key])]
          .filter(item => known.has(item))
          .map((item): [string, Change] => [item, 'changed'])
      );
    }
  };
  let live: CanvasSource['doc'] | undefined;
  let subs: ({ unsubscribe(): void } | undefined)[] = [];
  // A note that is opened later gets other models than it had for the host.
  const followModels = () => {
    const next = source();
    if (!next || next.doc === live) {
      return;
    }
    subs.forEach(sub => sub?.unsubscribe());
    live = next.doc;
    subs = [
      next.surface?.elementUpdated.subscribe(({ id, props }) =>
        dragged(id, Object.keys(props))
      ),
      next.doc.slots.blockUpdated.subscribe(event => {
        if (event.type === 'update') {
          dragged(event.id, [event.props.key]);
        }
      }),
    ];
  };
  followModels();
  const off = onDidChangeEditor?.(followModels);
  return () => {
    stopped = true;
    cancel?.();
    doc.off('beforeObserverCalls', started);
    doc.off('afterTransaction', ended);
    off?.();
    subs.forEach(sub => sub?.unsubscribe());
  };
}
