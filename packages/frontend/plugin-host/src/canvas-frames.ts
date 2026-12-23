import * as Y from 'yjs';

import type { CanvasSource } from './canvas-model';
import type { Box, CanvasTools, Edge } from './canvas-native';
import { PluginError } from './errors';
import { runningWrite } from './transactions';

type Block = Y.Map<unknown>;
type Members = Record<string, boolean>;

// What the current transaction has done to one canvas. Models and native
// indexes catch up only after it ends.
class Draft {
  /** New elements, with whether each is a block. */
  readonly added = new Map<string, boolean>();
  /** New elements whose frame the plugin named. */
  readonly pinned = new Set<string>();
  /** The container of each element whose membership changed. */
  readonly parents = new Map<string, string | null>();
  /** Elements whose position or connections changed, including new ones. */
  readonly moved = new Set<string>();
  /** Those of them for which the editor will route connectors again. */
  readonly routed = new Set<string>();
  /** Groups that lost an element, and so can have another size. */
  readonly regrouped = new Set<string>();
  /** The plugin write that will place connector labels before it ends. */
  write?: object;

  copy(): Draft {
    return Object.assign(new Draft(), {
      added: new Map(this.added),
      pinned: new Set(this.pinned),
      parents: new Map(this.parents),
      moved: new Set(this.moved),
      routed: new Set(this.routed),
      regrouped: new Set(this.regrouped),
      write: this.write,
    });
  }
}
const drafts = new WeakMap<Y.Doc, Draft>();

const contains = (outer: Box, inner: Box) =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

// Frames, their contents and their order, read from the shared data so that
// every change of the running transaction counts.
//
// The editor puts each new element in the frame under its centre once the
// transaction has ended. For a plugin that would be a second Undo step. The
// same choice is therefore made here first, and the editor finds nothing to do.
export function canvasFrames(
  gfx: CanvasSource,
  getTools: () => CanvasTools | undefined
) {
  const store = gfx.doc;
  if (!gfx.surface) {
    throw new PluginError('unavailable', 'Canvas surface unavailable');
  }
  const surface = gfx.surface;
  const doc = store.spaceDoc;
  const blocks = doc.getMap<Block>('blocks');
  const primitive = (id: string) => surface.elements.getValue()?.get(id);
  const tools = () => {
    const value = getTools();
    if (!value) {
      throw new PluginError('closed', 'Canvas editor changed');
    }
    return value;
  };

  function draft() {
    let current = drafts.get(doc);
    if (!current) {
      current = new Draft();
      drafts.set(doc, current);
      doc.once('beforeObserverCalls', () => drafts.delete(doc));
    }
    const write = runningWrite(doc);
    if (write && current.write !== write) {
      const before = current.copy();
      write.failed.push(() => drafts.set(doc, before));
      current.write = write;
      write.finish.push(placeLabels);
    }
    return current;
  }
  const pending = () => drafts.get(doc);

  function blockIds(flavour?: string) {
    const ids = new Set(surface.children.map(child => child.id));
    for (const [id, block] of pending()?.added ?? []) {
      if (block && !isNote(id)) {
        ids.add(id);
      }
    }
    return [...ids].filter(id => {
      const block = blocks.get(id);
      return block && (!flavour || block.get('sys:flavour') === flavour);
    });
  }
  const frames = () => blockIds('affine:frame');
  function isNote(id: string) {
    const block = blocks.get(id);
    return (
      block?.get('sys:flavour') === 'affine:note' &&
      block.get('prop:displayMode') !== 'doc'
    );
  }
  // Notes lie beside the surface. One that is only in the page is not drawn.
  function notes() {
    const list = blocks.get(store.root?.id ?? '')?.get('sys:children');
    return (list instanceof Y.Array ? (list.toArray() as string[]) : []).filter(
      isNote
    );
  }
  const onCanvas = (id: string) => {
    const holder = store.getParent(id)?.id;
    return (
      holder === surface.id ||
      (holder !== undefined && holder === store.root?.id && isNote(id))
    );
  };
  const isFrame = (id: string) =>
    blocks.get(id)?.get('sys:flavour') === 'affine:frame';

  const members = (frame: string) => {
    const value = blocks.get(frame)?.get('prop:childElementIds');
    return value instanceof Y.Map ? (value as Y.Map<boolean>) : undefined;
  };
  const children = (frame: string) =>
    [...(members(frame)?.keys() ?? [])].filter(
      id => blocks.has(id) || !!primitive(id)
    );
  // Change single entries: replacing the map would drop what another person
  // adds to the frame at the same time. An existing model ignores local writes
  // to the shared map, so go through it when there is one.
  function assign(frame: string, id: string, member: boolean) {
    const model = store.getBlock(frame)?.model;
    if (model) {
      const props = model.props as { childElementIds?: Members };
      if (!member) {
        delete props.childElementIds?.[id];
      } else if (props.childElementIds) {
        props.childElementIds[id] = true;
      } else {
        props.childElementIds = { [id]: true };
      }
      return;
    }
    const map = members(frame);
    if (!member) {
      map?.delete(id);
    } else if (map) {
      map.set(id, true);
    } else {
      blocks.get(frame)?.set('prop:childElementIds', new Y.Map([[id, true]]));
    }
  }

  /** What a group or mind map holds, without what was deleted since. */
  const groupMembers = (id: string) => {
    const value = primitive(id)?.get('children');
    return [...(value instanceof Y.Map ? value.keys() : [])].filter(
      child => blocks.has(child) || !!primitive(child)
    );
  };

  /** The frame, group or mind map that directly holds an element. */
  function parent(id: string): string | null {
    const changed = pending()?.parents;
    return changed?.has(id)
      ? (changed.get(id) ?? null)
      : (surface.getGroup(id)?.id ?? null);
  }
  function inside(id: string, container: string) {
    const seen = new Set<string>();
    let current: string | null = id;
    while (current && !seen.has(current)) {
      if (current === container) {
        return true;
      }
      seen.add(current);
      current = parent(current);
    }
    return false;
  }
  // A frame or group about to be deleted keeps its list, so that Undo brings it
  // back together with its contents.
  function move(
    id: string,
    target: string | null,
    removed?: ReadonlySet<string>
  ) {
    const { parents, pinned, regrouped } = draft();
    for (const frame of frames()) {
      if (frame !== target && !removed?.has(frame) && members(frame)?.has(id)) {
        assign(frame, id, false);
      }
    }
    // The editor takes a deleted block off the list of its group only after the
    // transaction, which would be a second Undo step.
    const holder = parent(id);
    const group = holder && !removed?.has(holder) && primitive(holder);
    if (group && group.get('type') === 'group') {
      (group.get('children') as Y.Map<boolean>).delete(id);
      regrouped.add(String(holder));
    }
    if (target && !members(target)?.has(id)) {
      assign(target, id, true);
    }
    parents.set(id, target);
    pinned.delete(id);
  }
  /** Move an element into a frame or a group, or onto the canvas itself. */
  function join(id: string, holder: string | null) {
    if (holder === null || isFrame(holder)) {
      move(id, holder);
    } else {
      move(id, null);
      const { parents, regrouped } = draft();
      const children = primitive(holder)?.get('children');
      (children as Y.Map<boolean>).set(id, true);
      parents.set(id, holder);
      regrouped.add(holder);
    }
    if (holder !== null && pending()?.added.has(id)) {
      draft().pinned.add(id);
    }
  }
  /**
   * The closest frame around a container that is not being removed. There can be
   * groups in between.
   */
  function around(id: string, removed?: ReadonlySet<string>) {
    const seen = new Set([id]);
    let current = parent(id);
    while (current && !seen.has(current)) {
      if (isFrame(current) && !removed?.has(current)) {
        return current;
      }
      seen.add(current);
      current = parent(current);
    }
    return null;
  }

  function parseBox(value: unknown): Box {
    const [x, y, w, h] = JSON.parse(String(value));
    return { x, y, w, h };
  }
  const typeOf = (id: string) => primitive(id)?.get('type');
  const isGroup = (id: string) =>
    ['group', 'mindmap'].includes(String(typeOf(id)));
  const nativeBox = (id: string) => {
    const model = gfx.getElementById(id);
    return model
      ? boxOf(model as { elementBound: Box })
      : parseBox(
          primitive(id)?.get('xywh') ?? blocks.get(id)?.get('prop:xywh')
        );
  };
  /**
   * The boxes that elements will have after the transaction. Connectors follow
   * their ends and groups their contents, but their models only do so later.
   */
  function measurer() {
    const known = new Map<string, Box>();
    const started = new Set<string>();
    function measure(id: string): Box {
      const done = known.get(id);
      // A connector can end at the group that contains it.
      if (done || started.has(id)) {
        return done ?? nativeBox(id);
      }
      started.add(id);
      const value = isGroup(id)
        ? groupBox(id)
        : (typeOf(id) === 'connector' && route(id)?.box) || nativeBox(id);
      known.set(id, value);
      return value;
    }
    // Follows GfxGroupLikeElementModel.
    function groupBox(id: string): Box {
      const children = primitive(id)?.get('children');
      const parts = [...(children instanceof Y.Map ? children.keys() : [])]
        .filter(
          child =>
            blocks.has(child) ||
            (primitive(child) && !primitive(child)?.get('hidden'))
        )
        .map(measure)
        .filter(({ x, y, w, h }) => x || y || w || h);
      if (!parts.length) {
        return { x: 0, y: 0, w: 0, h: 0 };
      }
      const x = Math.min(...parts.map(part => part.x));
      const y = Math.min(...parts.map(part => part.y));
      const right = Math.max(...parts.map(part => part.x + part.w));
      const bottom = Math.max(...parts.map(part => part.y + part.h));
      return { x, y, w: right - x, h: bottom - y };
    }
    const sized = (id: string) => Object.values(measure(id)).some(Boolean);
    /** Nothing if the editor will leave the connector as it is. */
    function route(id: string) {
      const model = surface.getElementById(id);
      const edge = (model ?? primitive(id)?.toJSON()) as Edge | undefined;
      if (!edge) {
        return undefined;
      }
      const { mode, source, target } = edge;
      const ends = [source, target];
      const state = pending();
      if (
        ![0, 1, 2].includes(mode) ||
        !ends.every(end =>
          end?.id ? primitive(end.id) || blocks.has(end.id) : end?.position
        ) ||
        (model &&
          ![id, ...ends.map(end => end.id)].some(
            key => key && (state?.moved.has(key) || (state && isGroup(key)))
          ))
      ) {
        return undefined;
      }
      // Nothing in the group exists, or none of it has a place yet.
      if (ends.some(end => end.id && isGroup(end.id) && !sized(end.id))) {
        return undefined;
      }
      const end = (key: string) => {
        const current = gfx.getElementById(key);
        if (current && isGroup(key)) {
          return tools().resized(current, measure(key));
        }
        const data = primitive(key);
        return (
          current ??
          (data &&
            tools().shape(
              String(data.get('shapeType')),
              String(data.get('xywh')),
              Number(data.get('rotate') ?? 0)
            )) ??
          (blocks.has(key) &&
            tools().shape(
              'rect',
              String(blocks.get(key)?.get('prop:xywh')),
              Number(blocks.get(key)?.get('prop:rotate') ?? 0)
            ))
        );
      };
      return tools().route({ mode, source, target }, end, model);
    }
    return { measure, route };
  }
  const box = (id: string) => measurer().measure(id);

  // The editor moves the label of a connector after the transaction. For a
  // plugin that would be a second Undo step, so it is done here first.
  function placeLabels() {
    const state = pending();
    if (!state) {
      return;
    }
    const edges = new Set<string>();
    const seen = new Set<string>();
    const visit = (id: string) => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      if (typeOf(id) === 'connector') {
        edges.add(id);
      }
      connectors(id).forEach(visit);
      const holder = parent(id);
      if (holder && isGroup(holder)) {
        visit(holder);
      }
    };
    [...state.routed, ...state.regrouped].forEach(visit);
    const { route } = measurer();
    for (const id of edges) {
      const label = route(id)?.label;
      const current = (
        surface.getElementById(id) as { labelXYWH?: number[] } | null
      )?.labelXYWH;
      // The same condition as in ConnectorPathGenerator.updatePath, also for a
      // position in an old note that is not a number.
      if (
        label &&
        current &&
        label.every(Number.isFinite) &&
        label.some((value, i) => !(Math.abs(value - current[i]) < 0.0001))
      ) {
        surface.updateElement<Record<string, unknown>>(id, {
          labelXYWH: label,
        });
      }
    }
  }
  const boxOf = ({ elementBound: { x, y, w, h } }: { elementBound: Box }) => ({
    x,
    y,
    w,
    h,
  });

  const order = (frame: string) =>
    blocks.get(frame)?.get('prop:presentationIndex') as string | undefined;
  // Frames without a place in the presentation come last, by layer.
  function compare(a: string, b: string) {
    const [left, right] = [order(a), order(b)];
    if (!left !== !right) {
      return left ? -1 : 1;
    }
    const layer = (id: string) =>
      left ? String(order(id)) : String(blocks.get(id)?.get('prop:index'));
    return layer(a) < layer(b) ? -1 : layer(a) > layer(b) ? 1 : 0;
  }
  const ordered = () => frames().sort(compare);

  // A new block has no model that knows whether it is locked.
  function isLocked(id: string): boolean {
    const isBlock = pending()?.added.get(id);
    if (isBlock === undefined) {
      return (
        (
          gfx.getElementById(id) as { isLocked?(): boolean } | null
        )?.isLocked?.() !== false
      );
    }
    const own = isBlock
      ? blocks.get(id)?.get('prop:lockedBySelf')
      : primitive(id)?.get('lockedBySelf');
    const holder = pending()?.parents.get(id);
    return !!own || (!!holder && isLocked(holder));
  }

  // Follows EdgelessFrameManager: the last presented frame under the centre,
  // unless it is locked. The margin is the one its hit test uses. A frame does
  // not join one that it covers, and nothing joins a frame that it contains, or
  // one below that. Once placed, an element stays in its frame while that is
  // under it, except that a frame drawn inside it takes over.
  function frameUnder(id: string, areas: { frame: string; area: Box }[]) {
    if (!areas.some(({ frame }) => frame !== id)) {
      return null;
    }
    const own = box(id);
    const [x, y] = [own.x + own.w / 2, own.y + own.h / 2];
    const under = areas.filter(
      ({ frame, area }) =>
        frame !== id &&
        x > area.x + 0.01 &&
        x < area.x + area.w - 0.01 &&
        y > area.y + 0.01 &&
        y < area.y + area.h - 0.01 &&
        !(isFrame(id) && contains(own, area))
    );
    const top = under.at(-1);
    const holdsTop = !!top && inside(top.frame, id);
    const current = pending()?.parents.get(id);
    if (
      current &&
      under.some(({ frame }) => frame === current) &&
      (holdsTop || !(top && inside(top.frame, current)))
    ) {
      return current;
    }
    return !top || holdsTop || isLocked(top.frame) ? null : top.frame;
  }
  /** Put new elements where the editor will look for them. */
  function place(ids: Iterable<string> = pending()?.added.keys() ?? []) {
    const { added, pinned } = draft();
    const areas = ordered().map(frame => ({ frame, area: box(frame) }));
    for (const id of ids) {
      if (added.has(id) && !pinned.has(id)) {
        move(id, frameUnder(id, areas));
      }
    }
  }
  /** Connectors that end at an element, as the shared data has them now. */
  function connectors(id: string) {
    const known = (
      surface as unknown as { getConnectors(id: string): { id: string }[] }
    ).getConnectors(id);
    return [
      ...new Set([...known.map(item => item.id), ...(pending()?.moved ?? [])]),
    ].filter(key => {
      const data = primitive(key);
      return (
        data?.get('type') === 'connector' &&
        ['source', 'target'].some(
          end => (data.get(end) as { id?: string } | undefined)?.id === id
        )
      );
    });
  }

  return {
    blockIds,
    notes,
    onCanvas,
    isFrame,
    frames: ordered,
    children,
    members: groupMembers,
    parent,
    inside,
    move,
    join,
    /** Elements that this transaction has created or moved so far. */
    touched: () => [...(pending()?.moved ?? [])],
    around,
    box,
    /** This transaction created the block, so no model exists for it yet. */
    fresh: (id: string) => !!pending()?.added.get(id),
    locked: isLocked,
    added(id: string, block: boolean) {
      const state = draft();
      state.added.set(id, block);
      state.moved.add(id);
      place([id]);
    },
    /** Models do not know yet which mind map new nodes belong to. */
    hold(map: string, nodes: Iterable<string>) {
      const { parents } = draft();
      for (const id of nodes) {
        parents.set(id, map);
      }
    },
    /** The label of a new connector needs a place on its route. */
    label(id: string) {
      draft().routed.add(id);
    },
    /** `reroute`: whether the editor will also route its connectors again. */
    moved(id: string, reroute = true) {
      const state = draft();
      state.moved.add(id);
      if (reroute) {
        state.routed.add(id);
      }
      if (!state.added.size) {
        return;
      }
      if (isFrame(id)) {
        place();
        return;
      }
      place([id, ...connectors(id)]);
    },
    removed(ids: Iterable<string>) {
      const state = draft();
      for (const id of ids) {
        state.added.delete(id);
        state.moved.delete(id);
        state.routed.delete(id);
        state.regrouped.delete(id);
        state.parents.delete(id);
      }
      place();
    },
    connectors,
    setChildren(frame: string, ids: string[]) {
      const { added, pinned } = draft();
      const next = new Set(ids);
      if (ids.some(id => inside(frame, id))) {
        move(frame, null);
      }
      const outer = around(frame);
      for (const id of children(frame)) {
        if (!next.has(id)) {
          move(id, outer);
        }
      }
      for (const id of next) {
        move(id, frame);
        if (added.has(id)) {
          pinned.add(id);
        }
      }
      place();
    },
    /** Take in what lies fully inside a new frame, as drawing one does. */
    adopt(frame: string) {
      const area = box(frame);
      const outer = parent(frame);
      const state = draft();
      const nearby = new Set([
        ...gfx.grid.search(area, { strict: true }).map(({ id }) => id),
        ...state.moved,
        ...[...state.moved].flatMap(connectors),
      ]);
      for (const id of nearby) {
        const holder = parent(id);
        if (
          !state.added.has(id) &&
          (blocks.has(id) || primitive(id)) &&
          (holder === null || holder === outer) &&
          !inside(frame, id) &&
          !isLocked(id) &&
          contains(area, box(id))
        ) {
          move(id, frame);
        }
      }
      place();
    },
    nextOrder: () =>
      tools().orderAfter(
        ordered()
          .map(order)
          .findLast(key => key) ?? null
      ),
    /**
     * Give the listed frames, in this order, the places they hold now. The
     * others keep their data as well, unless there is no room between them.
     */
    reorder(ids: string[], write: (id: string, key: string) => void) {
      const listed = new Set(ids);
      const queue = [...ids];
      const sequence = ordered().map(id =>
        listed.has(id) ? String(queue.shift()) : id
      );
      // Old frames without a key come last anyway.
      while (
        sequence.length &&
        !listed.has(sequence[sequence.length - 1]) &&
        !order(sequence[sequence.length - 1])
      ) {
        sequence.pop();
      }
      // Rewrite as few frames as possible, so that concurrent changes elsewhere
      // survive: keep a run that is already in order. One frame that is locked
      // counts for more than all that are not, and one that is not listed for
      // more than all that are.
      const keys = sequence.map(id => order(id) ?? '');
      const unit = sequence.length + 1;
      const weights = sequence.map(id =>
        listed.has(id) ? 1 : isLocked(id) ? unit * unit : unit
      );
      // Two people can have given neighbours the same key.
      const follows = (i: number, j: number) =>
        keys[j] < keys[i] ||
        (keys[j] === keys[i] &&
          j === i - 1 &&
          !listed.has(sequence[i]) &&
          !listed.has(sequence[j]));
      const best: number[] = [];
      const previous: number[] = [];
      for (let i = 0; i < keys.length; i++) {
        best[i] = keys[i] ? weights[i] : 0;
        previous[i] = -1;
        for (let j = 0; keys[i] && j < i; j++) {
          if (keys[j] && follows(i, j) && best[j] + weights[i] > best[i]) {
            best[i] = best[j] + weights[i];
            previous[i] = j;
          }
        }
      }
      const kept = new Set<number>();
      const most = Math.max(1, ...best);
      for (let i = best.indexOf(most); i >= 0; i = previous[i]) {
        kept.add(i);
      }
      if (weights.some((weight, i) => weight > unit && !kept.has(i))) {
        throw new PluginError(
          'read_only',
          'A locked frame would need another place in the presentation'
        );
      }
      let last: string | null = null;
      sequence.forEach((id, i) => {
        if (kept.has(i)) {
          last = keys[i];
          return;
        }
        const next = keys.find((_, j) => j > i && kept.has(j)) ?? null;
        last = tools().orderAfter(last, next);
        write(id, last);
      });
    },
  };
}

export type CanvasFrames = ReturnType<typeof canvasFrames>;
