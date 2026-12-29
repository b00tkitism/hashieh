import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';

import type { ActiveEditor } from './block-access';
import { attachmentProps } from './canvas-attachments';
import { customElements } from './canvas-custom';
import { canvasFrames } from './canvas-frames';
import {
  canvasReader,
  type CanvasSource,
  same,
  type Styled,
  writeStyle,
} from './canvas-model';
import type { Font } from './canvas-native';
import {
  type Arrangement,
  arrangement,
  type arrows,
  type Bounds,
  type CanvasElement,
  ids,
  type Kind,
  layouts,
  type MapNode,
  modes,
  type Of,
  type Patch,
  type PatchOf,
  patchSchema,
  type Query,
  querySchema,
  type Removal,
  removal,
  schema,
  type Vertex,
} from './canvas-schema';
import type { Contributions } from './contributions';
import { parse, PluginError } from './errors';
import { updateText } from './text-diff';

const layerRange = Symbol('plugin layers');

// The layer manager only sees the new models after the outer Yjs transaction
// commits. Share reservations between images, primitives and frames until then.
export function reserveIndex(
  gfx: Pick<CanvasSource, 'doc' | 'layer'>,
  behind = false
) {
  const doc = gfx.doc.spaceDoc;
  return doc.transact(transaction => {
    const range = transaction.meta.get(layerRange) as
      | { first: string; last: string }
      | undefined;
    let index = gfx.layer.generateIndex(behind);
    if (behind && range && index >= range.first) {
      index = generateKeyBetween(null, range.first);
    } else if (!behind && range && index <= range.last) {
      index = generateKeyBetween(range.last, null);
    }
    transaction.meta.set(layerRange, {
      first: behind || !range ? index : range.first,
      last: !behind || !range ? index : range.last,
    });
    return index;
  });
}

const arrowNames = {
  none: 'None',
  arrow: 'Arrow',
  triangle: 'Triangle',
  circle: 'Circle',
  diamond: 'Diamond',
} as const satisfies Record<(typeof arrows)[number], string>;

type Label = {
  text?: Y.Text;
  labelStyle: Font;
  labelXYWH?: number[];
  labelConstraints?: { hasMaxWidth: boolean; maxWidth: number };
  labelOffset: { distance: number };
  absolutePath: unknown[];
  getPointByOffsetDistance(distance: number): number[];
};
type TextModel = Font & { hasMaxWidth: boolean; text: Y.Text; xywh: string };

// What the caller leaves out is not compared, at any depth.
const agrees = (expected: unknown, known: unknown): boolean =>
  expected && typeof expected === 'object' && !Array.isArray(expected)
    ? Object.entries(expected).every(
        ([key, value]) =>
          value === undefined ||
          agrees(value, (known as Record<string, unknown> | undefined)?.[key])
      )
    : same(expected, known);

/** Throws "stale" unless the element still has all that `expected` names. */
export function assertUnchanged(
  current: CanvasElement,
  expected: Record<string, unknown>
) {
  const known = current as Record<string, unknown>;
  // The order of what is in a container means nothing.
  const sorted = (key: string, value: unknown) =>
    key === 'children' &&
    current.kind !== 'note' &&
    current.kind !== 'edgeless-text' &&
    Array.isArray(value)
      ? value.map(String).sort((a, b) => (a < b ? -1 : 1))
      : value;
  for (const [key, value] of Object.entries(expected)) {
    if (!agrees(sorted(key, value), sorted(key, known[key]))) {
      throw new PluginError('stale', 'Element changed');
    }
  }
}

// Keep native instances and their Yjs values inside the adapter. Fields that
// the public values do not name stay as they are.
export function canvasElements(
  gfx: CanvasSource,
  guard: () => void,
  write: (doc: object) => void,
  editor: () => Pick<ActiveEditor, 'Text' | 'canvas'>,
  contributions?: Contributions,
  mayReadFiles?: () => boolean
) {
  if (!gfx.surface) {
    throw new PluginError('unavailable', 'Canvas surface unavailable');
  }
  const surface = gfx.surface;
  const store = gfx.doc;
  const blocks = store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  const layout = canvasFrames(gfx, () => editor().canvas);
  const custom = customElements(gfx, guard, () => editor().Text, contributions);
  const reader = canvasReader(gfx, layout, custom, mayReadFiles);
  // Native indexes and block models are updated by Yjs observers after commit.
  // Consult the shared maps as well, so a deleted endpoint cannot be reattached
  // and a new image or frame can be edited by the code that inserted it.
  const present = (id: string) => surface.elements.getValue()?.has(id);
  const primitiveModel = reader.primitive;
  const onSurface = (id: string) => store.getParent(id)?.id === surface.id;
  const block = (id: string, flavour: string) => {
    const value = blocks.get(id);
    return value?.get('sys:flavour') === flavour && layout.onCanvas(id)
      ? value
      : undefined;
  };
  const locked = (id: string) => {
    guard();
    return layout.locked(id);
  };
  function element(id: string) {
    guard();
    return reader.element(id);
  }
  function edgeProps(
    { source, target, mode = 'straight' }: PatchOf<'connector'>,
    previous?: Of<'connector'>
  ) {
    if (
      !source ||
      !target ||
      (previous?.mode === mode &&
        same([previous.source, previous.target], [source, target]))
    ) {
      return {};
    }
    if ('id' in source && 'id' in target && source.id === target.id) {
      throw new PluginError('invalid', 'Connector endpoints must be distinct');
    }
    const end = (vertex: Vertex) => {
      if ('at' in vertex) {
        return { position: vertex.at };
      }
      const { id } = vertex;
      const kind = reader.kindOf(id);
      const model = gfx.getElementById(id) as { connectable?: boolean } | null;
      if (
        !kind ||
        kind === 'connector' ||
        kind === 'brush' ||
        kind === 'highlighter' ||
        model?.connectable === false ||
        custom.find(id)?.spec.canvas.connectable === false
      ) {
        throw new PluginError(
          kind ? 'invalid' : 'not_found',
          'Connector ends must be unlocked elements on this canvas that can be connected'
        );
      }
      if (locked(id)) {
        throw new PluginError(
          'read_only',
          'Connector ends must be unlocked elements on this canvas'
        );
      }
      return vertex;
    };
    return {
      source: end(source),
      target: end(target),
      mode: modes.indexOf(mode),
      controllers: [],
    };
  }
  const mapNode = (id: string) => {
    const holder = layout.parent(id);
    return holder && primitiveModel(holder)?.type === 'mindmap'
      ? holder
      : undefined;
  };
  // Removing one node makes the editor delete its whole branch, and moving one
  // breaks the layout of the map.
  const rejectMapNode = () => {
    throw new PluginError(
      'conflict',
      'This shape is part of a mind map. Change it in the mind map'
    );
  };
  const unlocked = (id: string, found: boolean | undefined) => {
    if (!found || locked(id)) {
      throw new PluginError(
        found ? 'read_only' : 'not_found',
        'Element missing, unsupported or locked'
      );
    }
  };
  const mutable = (id: string) => {
    const current = element(id);
    unlocked(id, !!current);
    if (current?.kind === 'shape' && mapNode(id)) {
      rejectMapNode();
    }
    return current as CanvasElement;
  };
  // A block has no model until the transaction that inserts it has ended.
  function setBlock(id: string, props: Record<string, unknown>) {
    if (!Object.keys(props).length) {
      return;
    }
    if (layout.fresh(id)) {
      const value = blocks.get(id);
      for (const [key, item] of Object.entries(props)) {
        // As the store writes an object.
        const isPlain = Object.getPrototypeOf(item ?? 0) === Object.prototype;
        value?.set(
          'prop:' + key,
          isPlain ? new Y.Map(Object.entries(item as object)) : item
        );
      }
    } else {
      store.updateBlock(id, props);
    }
  }
  function checkChildren(children: string[], frameId?: string) {
    if (new Set(children).size !== children.length) {
      throw new PluginError('invalid', 'Frame children must be distinct');
    }
    for (const id of children) {
      const holder = blocks.has(id) ? store.getParent(id)?.id : undefined;
      const found =
        id !== surface.id &&
        (present(id) || holder === surface.id || holder === store.root?.id);
      if (!found) {
        throw new PluginError('not_found', 'Unknown canvas element');
      }
      if (frameId && layout.inside(frameId, id)) {
        throw new PluginError('invalid', 'A frame cannot contain itself');
      }
      const container = layout.parent(id);
      if (frameId && container === frameId) {
        continue;
      }
      if (locked(id)) {
        throw new PluginError('read_only', 'Frame contents are locked');
      }
      if (container && !block(container, 'affine:frame')) {
        throw new PluginError(
          'conflict',
          'Elements of a group or mind map belong to it, not to a frame'
        );
      }
    }
  }
  const childIds = (id: string): string[] =>
    // The model of a group only gets its list after the transaction.
    blocks.get(id)?.get('sys:flavour') === 'affine:frame'
      ? layout.children(id)
      : layout.members(id);
  function contents(...holders: string[]) {
    const found = new Set<string>();
    const visit = (id: string) => {
      if (!found.has(id)) {
        found.add(id);
        childIds(id).forEach(visit);
      }
    };
    holders.flatMap(childIds).forEach(visit);
    holders.forEach(id => found.delete(id));
    return found;
  }
  function shift(ids: Iterable<string>, x: number, y: number) {
    const moved = (xywh: unknown) => {
      const [left, top, ...size] = JSON.parse(String(xywh));
      return JSON.stringify([left + x, top + y, ...size]);
    };
    for (const id of ids) {
      const model = primitiveModel(id);
      if (!model) {
        setBlock(id, { xywh: moved(blocks.get(id)?.get('prop:xywh')) });
      } else if (model.type === 'connector') {
        // An attached end follows its element. A free one has a position.
        const ends = model as typeof model &
          Record<
            'source' | 'target',
            { id?: string; position?: [number, number] } | undefined
          >;
        const props: Record<string, unknown> = {};
        for (const end of ['source', 'target'] as const) {
          const { id: attached, position } = ends[end] ?? {};
          if (!attached && position) {
            props[end] = { position: [position[0] + x, position[1] + y] };
          }
        }
        if (Object.keys(props).length) {
          surface.updateElement(id, props);
        }
      } else if (!('childIds' in model)) {
        surface.updateElement<{ xywh: string }>(id, {
          xywh: moved(model.xywh),
        });
      }
      layout.moved(id);
    }
  }
  function checkFrame(
    id: string,
    { bounds, children, moveContents }: PatchOf<'frame'>,
    current: Of<'frame'>
  ) {
    if (children) {
      checkChildren(children, id);
      const next = new Set(children);
      if (
        layout.children(id).some(child => !next.has(child) && locked(child))
      ) {
        throw new PluginError('read_only', 'Frame contents are locked');
      }
    }
    const [x, y] = bounds
      ? [bounds[0] - current.bounds[0], bounds[1] - current.bounds[1]]
      : [0, 0];
    const move = !!moveContents && !!(x || y);
    if (move) {
      // What a new list leaves out stays where it is.
      const listed = children ?? childIds(id);
      if ([...listed, ...contents(...listed)].some(locked)) {
        throw new PluginError('read_only', 'Frame contents are locked');
      }
    }
    return { x, y, move };
  }
  function updateFrame(
    id: string,
    patch: PatchOf<'frame'>,
    current: Of<'frame'>
  ) {
    const { children, title } = patch;
    const { x, y, move } = checkFrame(id, patch, current);
    if (children) {
      layout.setChildren(id, children);
    }
    if (title !== undefined) {
      const text = blocks.get(id)?.get('prop:title');
      if (text instanceof Y.Text) {
        updateText(text, title);
      } else {
        setBlock(id, { title: new (editor().Text)(title) });
      }
    }
    setBlock(id, writeStyle('frame', patch.style ?? {}, current.style));
    if (patch.bounds && !same(patch.bounds, current.bounds)) {
      setBlock(id, { xywh: JSON.stringify(patch.bounds) });
      if (move) {
        shift(contents(id), x, y);
      }
      layout.moved(id);
    }
  }
  /** Write native fields of an element of either sort. */
  function set(id: string, props: Record<string, unknown>) {
    if (!Object.keys(props).length) {
      return;
    }
    if (present(id)) {
      surface.updateElement(id, props);
    } else {
      setBlock(id, props);
    }
  }
  const sharedText = (id: string, key = 'text') => {
    const text = surface.elements.getValue()?.get(id)?.get(key);
    return text instanceof Y.Text ? text : undefined;
  };
  /** Give a text element the size of its text. */
  function fitText(id: string, [x, y, w]: Bounds) {
    const model = primitiveModel(id) as unknown as TextModel;
    const size = editor().canvas.measure(
      model.text,
      model,
      model.hasMaxWidth ? w : Number.MAX_SAFE_INTEGER,
      model.hasMaxWidth
    );
    const xywh = JSON.stringify([x, y, model.hasMaxWidth ? w : size.w, size.h]);
    if (xywh !== model.xywh) {
      set(id, { xywh });
    }
  }
  /** Give a connector label the size of its text, around the same centre. */
  function fitLabel(id: string) {
    const model = primitiveModel(id) as unknown as Label;
    const { text, labelStyle, labelConstraints } = model;
    if (!text) {
      return;
    }
    const { canvas } = editor();
    const most = labelConstraints?.hasMaxWidth
      ? labelConstraints.maxWidth
      : Number.MAX_SAFE_INTEGER;
    const free = canvas.measure(text, labelStyle, most, false);
    const { w, h } =
      free.w < most ? free : canvas.measure(text, labelStyle, most, true);
    // The editor places the label again only if the connector gets a new route.
    const [left, top] = model.absolutePath.length
      ? model.getPointByOffsetDistance(model.labelOffset.distance)
      : [0, 0];
    const [x, y, oldW, oldH] = model.labelXYWH ?? [left, top, 0, 0];
    set(id, {
      labelXYWH: [x + (oldW - w) / 2, y + (oldH - h) / 2, w, h],
    });
    layout.label(id);
  }
  const changedEdge = (
    { source, target, mode }: PatchOf<'connector'>,
    current: Of<'connector'>
  ) =>
    edgeProps(
      {
        kind: 'connector',
        source: source ?? current.source,
        target: target ?? current.target,
        mode: mode ?? current.mode,
      },
      current
    );
  function updateConnector(
    id: string,
    patch: PatchOf<'connector'>,
    current: Of<'connector'>
  ) {
    const edge = changedEdge(patch, current);
    const label = primitiveModel(id) as unknown as Label;
    const props: Record<string, unknown> = {
      ...edge,
      ...writeStyle(
        'connector',
        patch.style ?? {},
        current.style,
        label.labelStyle
      ),
    };
    if (patch.startArrow && patch.startArrow !== current.startArrow) {
      props.frontEndpointStyle = arrowNames[patch.startArrow];
    }
    if (patch.endArrow && patch.endArrow !== current.endArrow) {
      props.rearEndpointStyle = arrowNames[patch.endArrow];
    }
    const retitled = patch.label !== undefined && patch.label !== current.label;
    const text = sharedText(id);
    if (retitled && !patch.label) {
      Object.assign(props, { text: undefined, labelXYWH: undefined });
    } else if (retitled && text) {
      updateText(text, patch.label as string);
    } else if (retitled) {
      props.text = new Y.Text(patch.label);
    }
    set(id, props);
    if ((retitled && patch.label) || (props.labelStyle && current.label)) {
      fitLabel(id);
    }
    if (Object.keys(edge).length) {
      layout.moved(id);
    }
  }
  function checkGroup(children: string[], container?: string) {
    if (new Set(children).size !== children.length) {
      throw new PluginError('invalid', 'Group elements must be distinct');
    }
    const holders = new Set(
      children.map(id => {
        if (!reader.kindOf(id)) {
          throw new PluginError('not_found', 'Unknown canvas element');
        }
        if (container && layout.inside(container, id)) {
          throw new PluginError('invalid', 'A group cannot contain itself');
        }
        const holder = layout.parent(id);
        if (holder && holder === container) {
          return layout.parent(container);
        }
        if (locked(id)) {
          throw new PluginError('read_only', 'Element locked');
        }
        if (mapNode(id)) {
          rejectMapNode();
        }
        return holder;
      })
    );
    if (container) {
      holders.add(layout.parent(container));
    }
    if (holders.size > 1) {
      throw new PluginError(
        'conflict',
        'Elements of a group must come from the same frame or group'
      );
    }
    return [...holders][0] ?? null;
  }
  function insertGroup(children: string[], title = 'Group') {
    if (!children.length) {
      throw new PluginError('invalid', 'A group needs an element');
    }
    const holder = checkGroup(children);
    const id = surface.addElement({
      type: 'group',
      title: new Y.Text(title),
      children: new Y.Map(),
      index: reserveIndex(gfx),
    });
    // Its size is known only once it has its elements.
    children.forEach(child => layout.join(child, id));
    layout.added(id, false);
    if (holder) {
      layout.join(id, holder);
    }
    return id;
  }
  function checkGroupPatch(
    id: string,
    { children, bounds }: PatchOf<'group'>,
    current: Of<'group'>
  ) {
    if (bounds && !current.bounds) {
      throw new PluginError('invalid', 'The group is empty');
    }
    const [, , w, h] = current.bounds ?? [0, 0, 0, 0];
    if (bounds && !same(bounds.slice(2), [w, h])) {
      throw new PluginError(
        'invalid',
        'The size of a group follows its elements'
      );
    }
    const next = new Set(children ?? current.children);
    const leaving = current.children.filter(child => !next.has(child));
    if (children) {
      checkGroup(children, id);
    }
    const moving = bounds && !same(bounds, current.bounds) ? bounds : undefined;
    if ([...leaving, ...(moving ? contents(id) : [])].some(locked)) {
      throw new PluginError('read_only', 'Group elements are locked');
    }
    return { leaving, moving };
  }
  function updateGroup(
    id: string,
    patch: PatchOf<'group'>,
    current: Of<'group'>
  ) {
    const { children, title } = patch;
    const { leaving, moving } = checkGroupPatch(id, patch, current);
    const [x, y] = current.bounds ?? [0, 0];
    for (const child of leaving) {
      layout.join(child, layout.parent(id));
      // Someone else can have put it into a frame, which then counts as its
      // parent, while this group still lists it.
      mapDetails(id)?.delete(child);
    }
    children
      ?.filter(child => !current.children.includes(child))
      .forEach(child => layout.join(child, id));
    if (title !== undefined && title !== current.title) {
      const text = sharedText(id, 'title');
      if (text) {
        updateText(text, title);
      } else {
        set(id, { title: new Y.Text(title) });
      }
    }
    if (moving) {
      shift(contents(id), moving[0] - x, moving[1] - y);
    }
    if (moving || children) {
      layout.moved(id);
    }
  }
  type MapDetail = { index: string; parent?: string; collapsed?: boolean };
  const mapDetails = (id: string) =>
    surface.elements.getValue()?.get(id)?.get('children') as
      | Y.Map<MapDetail>
      | undefined;
  function checkTree(current: MapNode, root: MapNode) {
    const nodes = new Map<string, MapNode>();
    const collect = (node: MapNode) => {
      nodes.set(String(node.id), node);
      node.children?.forEach(collect);
    };
    collect(current);
    const kept = new Set<string>();
    const check = (node: MapNode) => {
      if (node.id !== undefined) {
        if (!nodes.has(node.id) || kept.has(node.id)) {
          throw new PluginError(
            nodes.has(node.id) ? 'invalid' : 'not_found',
            'Unknown or repeated mind map node'
          );
        }
        kept.add(node.id);
      }
      node.children?.forEach(check);
    };
    const top = { ...root, id: root.id ?? current.id };
    if (top.id !== current.id) {
      throw new PluginError('invalid', 'The root of a mind map stays the same');
    }
    check(top);
    const gone = [...nodes.keys()].filter(key => !kept.has(key));
    if (gone.some(key => layout.connectors(key).length)) {
      throw new PluginError(
        'conflict',
        'Disconnect the connectors of removed mind map nodes first'
      );
    }
    return { nodes, top, gone };
  }
  /** Give the nodes the order, texts and parents of a tree. */
  function setTree(id: string, current: MapNode, root: MapNode) {
    const { nodes, top, gone } = checkTree(current, root);
    const details = mapDetails(id);
    const place = (node: MapNode, parent?: string, after?: string) => {
      const text = node.text;
      const key =
        node.id ??
        surface.addElement({ type: 'shape', text: new Y.Text(text) });
      const old = details?.get(key);
      if (node.id !== undefined && text !== nodes.get(key)?.text) {
        const shared = sharedText(key);
        if (shared) {
          updateText(shared, text);
        } else {
          set(key, { text: new Y.Text(text) });
        }
      }
      const index =
        old && old.parent === parent && (!after || old.index > after)
          ? old.index
          : generateKeyBetween(after ?? null, null);
      const detail: MapDetail = { ...old, index };
      if (parent) {
        detail.parent = parent;
      }
      if (!same(detail, old)) {
        details?.set(key, detail);
      }
      let last: string | undefined;
      node.children?.forEach(child => {
        last = place(child, key, last);
      });
      return index;
    };
    place(top);
    for (const key of gone) {
      details?.delete(key);
      surface.elements.getValue()?.delete(key);
    }
  }
  function checkMindmap(
    id: string,
    { bounds, root, layout: direction, theme }: PatchOf<'mindmap'>,
    current: Of<'mindmap'>
  ) {
    if (
      (bounds || root || direction || theme) &&
      [...contents(id)].some(locked)
    ) {
      throw new PluginError('read_only', 'Mind map nodes are locked');
    }
    const [, , w, h] = current.bounds;
    if (bounds && !same(bounds.slice(2), [w, h])) {
      throw new PluginError(
        'invalid',
        'The size of a mind map follows its nodes'
      );
    }
    if (root && !same(root, current.root)) {
      checkTree(current.root, root);
    }
  }
  function updateMindmap(
    id: string,
    patch: PatchOf<'mindmap'>,
    current: Of<'mindmap'>
  ) {
    const { bounds, root, layout: direction, theme } = patch;
    checkMindmap(id, patch, current);
    const nodes = contents(id);
    const [x, y] = current.bounds;
    const props: Record<string, unknown> = {};
    if (direction && direction !== current.layout) {
      props.layoutType = layouts.indexOf(direction);
      // The editor opens the branches again, but after this Undo step.
      const details = mapDetails(id);
      for (const { id: key } of current.root.children ?? []) {
        const { collapsed, ...detail } = details?.get(String(key)) ?? {};
        if (collapsed !== undefined) {
          details?.set(String(key), detail as MapDetail);
        }
      }
    }
    if (theme && theme !== current.theme) {
      props.style = theme;
    }
    const changed = root && !same(root, current.root);
    if (changed) {
      setTree(id, current.root, root);
      layout.hold(id, contents(id));
    }
    set(id, props);
    const [left, top] = bounds ?? [x, y];
    if (changed || Object.keys(props).length) {
      editor().canvas.layoutMindmap(primitiveModel(id) as object, [left, top]);
    } else if (left !== x || top !== y) {
      shift(nodes, left - x, top - y);
    } else {
      return;
    }
    contents(id).forEach(node => layout.moved(node));
    layout.moved(id);
  }
  // The editor does not delete this one either.
  const isPageNote = (id: string) =>
    !!block(id, 'affine:note') &&
    layout
      .notes()
      .find(
        note => blocks.get(note)?.get('prop:displayMode') !== 'edgeless'
      ) === id;
  /**
   * All that goes with these elements. Throws if one of it has to stay.
   * `patches` are changes that will be written before the removal.
   */
  function doomedBy(
    requested: ReadonlyMap<string, Removal>,
    patches?: ReadonlyMap<string, Patch>
  ) {
    const membersAfter = (id: string) => {
      const patch = patches?.get(id);
      return (patch?.kind === 'group' && patch.children) || childIds(id);
    };
    const isDetached = (edge: string, id: string) => {
      const patch = patches?.get(edge);
      const current = patch && element(edge);
      return (
        patch?.kind === 'connector' &&
        current?.kind === 'connector' &&
        ![patch.source ?? current.source, patch.target ?? current.target].some(
          end => 'id' in end && end.id === id
        )
      );
    };
    const doomed = new Map<string, Removal>();
    const visit = (id: string, options: Removal, named: boolean) => {
      if (doomed.has(id)) {
        return;
      }
      const type = primitiveModel(id)?.type;
      const isFrame = !!block(id, 'affine:frame');
      unlocked(id, named ? !!reader.kindOf(id) : !!type || blocks.has(id));
      if (named && isPageNote(id)) {
        throw new PluginError(
          'conflict',
          'This note holds the text of the page'
        );
      }
      const map = mapNode(id);
      if (map && !doomed.has(map)) {
        rejectMapNode();
      }
      doomed.set(id, options);
      if (!isFrame || options.contents === 'remove') {
        childIds(id).forEach(child => visit(child, options, false));
      } else if (
        !options.contents &&
        childIds(id).some(child => !requested.has(child))
      ) {
        throw new PluginError(
          'conflict',
          'The frame is not empty. Choose whether to keep or remove its contents'
        );
      }
    };
    requested.forEach((options, id) => visit(id, options, true));
    // Removing a connector can empty a group, and other connectors can end at
    // that group. This loop also visits what it adds.
    for (const [id, options] of doomed) {
      // The editor deletes a group that has lost its last element, but only
      // after this transaction.
      const holder = layout.parent(id);
      if (
        holder &&
        primitiveModel(holder)?.type === 'group' &&
        membersAfter(holder).every(child => doomed.has(child))
      ) {
        doomed.set(holder, options);
      }
      for (const edge of layout.connectors(id)) {
        if (doomed.has(edge) || isDetached(edge, id)) {
          continue;
        }
        if (options.connectors !== 'remove') {
          throw new PluginError(
            'conflict',
            'Disconnect attached connectors first, or remove them as well'
          );
        }
        unlocked(edge, true);
        doomed.set(edge, options);
      }
    }
    return new Set(doomed.keys());
  }
  function removeElements(
    doc: object,
    elements: string[],
    options: Removal = {}
  ) {
    write(doc);
    const how = parse(removal, options);
    // Check everything before the first change.
    const doomed = doomedBy(
      new Map(parse(ids, elements).map(id => [id, how] as const))
    );
    removeDoomed(doomed);
  }
  /** Removes just these, which `doomedBy` has found. */
  function removeDoomed(doomed: ReadonlySet<string>) {
    for (const id of doomed) {
      if (block(id, 'affine:frame')) {
        const outer = layout.around(id, doomed);
        for (const child of layout.children(id)) {
          if (!doomed.has(child)) {
            layout.move(child, outer, doomed);
          }
        }
      }
    }
    for (const id of doomed) {
      layout.move(id, null, doomed);
    }
    // Frames go first. An element deleted earlier would be taken off the list
    // of its frame, and Yjs does not restore such an entry on other devices
    // when Undo brings back the frame.
    for (const id of doomed) {
      if (block(id, 'affine:frame')) {
        store.deleteBlock(id);
      }
    }
    // Deleting a group or mind map deletes its elements too.
    const groups = [...doomed].filter(
      id => present(id) && childIds(id).length > 0
    );
    for (const id of [...groups, ...doomed]) {
      if (present(id)) {
        surface.deleteElement(id);
      }
    }
    for (const id of doomed) {
      if (blocks.has(id)) {
        store.deleteBlock(id);
      }
    }
    layout.removed(doomed);
  }
  function insertFrame(input: Of<'frame'>) {
    const { children } = input;
    if (children) {
      checkChildren(children);
    }
    const id = store.addBlock(
      'affine:frame',
      {
        xywh: JSON.stringify(input.bounds),
        title: new (editor().Text)(input.title ?? ''),
        index: reserveIndex(gfx, true),
        presentationIndex: layout.nextOrder(),
        childElementIds: {},
        ...writeStyle('frame', input.style ?? {}),
      },
      surface.id
    );
    layout.added(id, true);
    if (children) {
      layout.setChildren(id, children);
    } else {
      layout.adopt(id);
    }
    return id;
  }
  function insertNote(input: Of<'note'>) {
    if (input.children) {
      throw new PluginError(
        'invalid',
        'Give a new note text, or add blocks with DocHandle.insertBlock'
      );
    }
    const { root } = store;
    if (!root) {
      throw new PluginError('unavailable', 'The document has no page');
    }
    const id = store.addBlock(
      'affine:note',
      {
        xywh: JSON.stringify(input.bounds),
        index: reserveIndex(gfx),
        displayMode: 'edgeless',
        ...writeStyle('note', input.style ?? {}),
      },
      root.id
    );
    for (const line of (input.text ?? '').split('\n')) {
      store.addBlock(
        'affine:paragraph',
        { text: new (editor().Text)(line) },
        id
      );
    }
    layout.added(id, true);
    return id;
  }
  function insertBoardBlock(
    doc: object,
    input: Of<'attachment' | 'edgeless-text'>
  ) {
    const text = input.kind === 'edgeless-text' ? input : undefined;
    if (
      text?.children ||
      (text?.text !== undefined && text.latex !== undefined)
    )
      throw new PluginError(
        'invalid',
        'Start the text box with text or an equation'
      );
    const flavour =
      input.kind === 'attachment'
        ? 'affine:attachment'
        : 'affine:edgeless-text';
    const props =
      input.kind === 'attachment'
        ? attachmentProps(doc, input)
        : {
            hasMaxWidth: input.wrap ?? true,
            ...writeStyle(input.kind, input.style ?? {}),
          };
    const id = store.addBlock(
      flavour,
      {
        ...props,
        xywh: JSON.stringify(input.bounds),
        index: reserveIndex(gfx),
        ...(input.rotate !== undefined && { rotate: input.rotate }),
      },
      surface.id
    );
    if (text) {
      // The native surface has no standalone equation block. Its text
      // box supports both equations and ordinary editable paragraphs.
      if (text.latex !== undefined)
        store.addBlock('affine:latex', { latex: text.latex }, id);
      else
        for (const line of (text.text ?? '').split('\n'))
          store.addBlock(
            'affine:paragraph',
            { text: new (editor().Text)(line) },
            id
          );
    }
    layout.added(id, true);
    return id;
  }
  /** The fields of a new element that need no other element. */
  function primitiveProps(
    input: Of<
      'shape' | 'text' | 'brush' | 'highlighter' | 'connector' | 'mindmap'
    >
  ): Record<string, unknown> {
    const rotate =
      'rotate' in input && input.rotate ? { rotate: input.rotate } : {};
    switch (input.kind) {
      case 'shape': {
        const { text, style = {} } = input;
        const filled =
          input.filled ??
          (style.fill === undefined ? undefined : style.fill !== 'transparent');
        return {
          shapeType: input.shape,
          xywh: JSON.stringify(input.bounds),
          ...(filled === undefined ? {} : { filled }),
          ...(text === undefined ? {} : { text: new Y.Text(text) }),
          ...writeStyle('shape', style),
          ...rotate,
        };
      }
      case 'text':
        return {
          xywh: JSON.stringify(input.bounds),
          text: new Y.Text(input.text),
          hasMaxWidth: true,
          ...writeStyle('text', input.style ?? {}),
          ...rotate,
        };
      case 'brush':
      case 'highlighter': {
        const { points, style = {} } = input;
        return { ...writeStyle(input.kind, style), points, ...rotate };
      }
      case 'connector':
        return {
          ...edgeProps(input),
          ...(input.startArrow && {
            frontEndpointStyle: arrowNames[input.startArrow],
          }),
          ...(input.endArrow && {
            rearEndpointStyle: arrowNames[input.endArrow],
          }),
          ...(input.label && { text: new Y.Text(input.label) }),
        };
      case 'mindmap': {
        const plain = ({ text, children = [] }: MapNode): object => ({
          text,
          children: children.map(plain),
        });
        return {
          children: plain(input.root),
          layoutType: layouts.indexOf(input.layout ?? 'right'),
          style: input.theme ?? 1,
        };
      }
    }
  }
  function insertElement(doc: object, input: CanvasElement) {
    write(doc);
    const parsed = parse(schema, input);
    switch (parsed.kind) {
      case 'frame':
        return insertFrame(parsed);
      case 'note':
        return insertNote(parsed);
      case 'attachment':
      case 'edgeless-text':
        return insertBoardBlock(doc, parsed);
      case 'embed':
        throw new PluginError(
          'invalid',
          'Use the reviewed canvas embed request'
        );
      case 'custom': {
        const { bounds } = parsed;
        const id = custom.insert(store, parsed, bounds, reserveIndex(gfx));
        layout.added(id, true);
        return id;
      }
      case 'group':
        return insertGroup(parsed.children, parsed.title);
      case 'unsupported':
        throw new PluginError(
          'invalid',
          'The SDK cannot create this kind of element'
        );
    }
    const id = surface.addElement({
      type: parsed.kind,
      ...primitiveProps(parsed),
      index: reserveIndex(gfx),
    });
    if (parsed.kind === 'text') {
      fitText(id, parsed.bounds);
    } else if (parsed.kind === 'mindmap') {
      layout.hold(id, contents(id));
      editor().canvas.layoutMindmap(
        primitiveModel(id) as object,
        parsed.bounds
      );
    } else if (parsed.kind === 'connector') {
      const { labelStyle } = primitiveModel(id) as unknown as Label;
      const { style = {} } = parsed;
      set(id, writeStyle('connector', style, {}, labelStyle));
      if (parsed.label) {
        fitLabel(id);
      }
    }
    layout.added(id, false);
    return id;
  }

  /** What can only be changed in another way must be as it was. */
  function checkFixed(patch: Patch, current: CanvasElement) {
    const next = patch as Record<string, unknown>;
    const known = current as Record<string, unknown>;
    for (const key of [
      'locked',
      'parent',
      'type',
      'flavour',
      'block',
      'sourceId',
      'size',
      'mime',
    ]) {
      if (next[key] !== undefined && next[key] !== known[key]) {
        if (key === 'sourceId' || key === 'size' || key === 'mime')
          throw new PluginError(
            'invalid',
            'An attachment keeps its original file'
          );
        throw new PluginError(
          'invalid',
          key === 'flavour' || key === 'block'
            ? 'An element keeps its block'
            : 'Use arrange, or the children of a frame or group, to change this'
        );
      }
    }
    if (
      (patch.kind === 'note' || patch.kind === 'edgeless-text') &&
      (patch.text !== undefined ||
        ('latex' in patch && patch.latex !== undefined) ||
        (patch.children && !same(patch.children, known.children)))
    ) {
      throw new PluginError(
        'invalid',
        'Change the blocks of a note with the methods of DocHandle'
      );
    }
  }
  /** The fields of elements that have no method of their own here. */
  function checkFields(id: string, patch: Patch, current: CanvasElement) {
    const known = current as Of<'shape'>;
    if ('rotate' in patch && (patch.rotate ?? 0) !== (known.rotate ?? 0)) {
      const canTurn =
        patch.kind !== 'unsupported' ||
        (present(id)
          ? 'rotate' in (primitiveModel(id) as object)
          : blocks.get(id)?.has('prop:rotate'));
      if (!canTurn) {
        throw new PluginError('invalid', 'This element cannot be rotated');
      }
    }
    if (
      (patch.kind === 'brush' || patch.kind === 'highlighter') &&
      patch.points &&
      !same(patch.points, (current as Of<'brush'>).points) &&
      patch.bounds &&
      !same(patch.bounds, known.bounds)
    ) {
      throw new PluginError('invalid', 'Give either points or bounds');
    }
  }
  /** Throws what `updateElement` would throw now, and writes nothing. */
  function checkUpdate(id: string, input: Patch) {
    const patch = parse(patchSchema, input);
    const current = mutable(id);
    if (current.kind !== patch.kind) {
      throw new PluginError('stale', 'Element kind changed');
    }
    checkFixed(patch, current);
    switch (patch.kind) {
      case 'frame':
        checkFrame(id, patch, current as Of<'frame'>);
        return;
      case 'connector':
        changedEdge(patch, current as Of<'connector'>);
        return;
      case 'group':
        checkGroupPatch(id, patch, current as Of<'group'>);
        return;
      case 'mindmap':
        checkMindmap(id, patch, current as Of<'mindmap'>);
        return;
      case 'custom': {
        const { flavour, text, props } = current as Of<'custom'>;
        contributions?.validateBlock({
          flavour,
          text: patch.text ?? text,
          props: { ...props, ...patch.props } as typeof props,
        });
        break;
      }
    }
    checkFields(id, patch, current);
  }
  function updateElement(
    doc: object,
    id: string,
    input: Patch,
    expected?: CanvasElement
  ) {
    write(doc);
    const patch = parse(patchSchema, input);
    const current = mutable(id);
    if (current.kind !== patch.kind) {
      throw new PluginError('stale', 'Element kind changed');
    }
    if (expected !== undefined) {
      assertUnchanged(current, parse(schema, expected));
    }
    checkFixed(patch, current);
    // Write only what differs. A value sent back unchanged would compete
    // with another person's edit of the same field.
    switch (patch.kind) {
      case 'frame':
        updateFrame(id, patch, current as Of<'frame'>);
        return;
      case 'connector':
        updateConnector(id, patch, current as Of<'connector'>);
        return;
      case 'group':
        updateGroup(id, patch, current as Of<'group'>);
        return;
      case 'mindmap':
        updateMindmap(id, patch, current as Of<'mindmap'>);
        return;
      case 'custom':
        custom.update(id, patch);
        write(doc);
        break;
    }
    checkFields(id, patch, current);
    const known = current as Of<'shape'>;
    const props: Record<string, unknown> = {};
    if ('style' in patch && patch.style) {
      Object.assign(
        props,
        writeStyle(patch.kind as Styled, patch.style, known.style)
      );
    }
    if (patch.bounds && !same(patch.bounds, known.bounds)) {
      props.xywh = JSON.stringify(patch.bounds);
    }
    if (
      'rotate' in patch &&
      patch.rotate !== undefined &&
      patch.rotate !== (known.rotate ?? 0)
    ) {
      props.rotate = patch.rotate;
    }
    if (
      (patch.kind === 'brush' || patch.kind === 'highlighter') &&
      patch.points
    ) {
      const { points } = current as Of<'brush'>;
      if (!same(patch.points, points)) {
        props.points = patch.points;
      }
    }
    if (
      patch.kind === 'edgeless-text' &&
      patch.wrap !== undefined &&
      patch.wrap !== (current as Of<'edgeless-text'>).wrap
    )
      props.hasMaxWidth = patch.wrap;
    if (patch.kind === 'attachment') {
      for (const key of ['name', 'caption'] as const) {
        if (
          patch[key] !== undefined &&
          patch[key] !== (current as Of<'attachment'>)[key]
        )
          props[key] = patch[key];
      }
    }
    if (patch.kind === 'shape') {
      if (patch.shape && patch.shape !== known.shape) {
        props.shapeType = patch.shape;
      }
      // A shape without a fill still has a colour, which can be this one.
      const fill = patch.style?.fill;
      const filled =
        patch.filled ??
        (fill === undefined ? undefined : fill !== 'transparent');
      if (filled !== undefined && filled !== known.filled) {
        props.filled = filled;
      }
    }
    let retyped = false;
    if (
      (patch.kind === 'shape' || patch.kind === 'text') &&
      patch.text !== undefined &&
      patch.text !== known.text
    ) {
      const text = sharedText(id);
      retyped = true;
      if (text) {
        updateText(text, patch.text);
      } else {
        props.text = new Y.Text(patch.text);
      }
    }
    set(id, props);
    if (
      patch.kind === 'text' &&
      (retyped || props.xywh || props.fontSize !== undefined)
    ) {
      if (props.xywh && patch.bounds?.[2] !== known.bounds[2]) {
        set(id, { hasMaxWidth: true });
      }
      fitText(id, patch.bounds ?? known.bounds);
      layout.moved(id);
    } else if (
      props.xywh ||
      props.shapeType ||
      props.points ||
      props.rotate !== undefined
    ) {
      layout.moved(id, !!(props.xywh || props.points || 'rotate' in props));
    }
  }

  const orderKey = (id: string) =>
    String(
      surface.elements.getValue()?.get(id)?.get('index') ??
        blocks.get(id)?.get('prop:index')
    );
  /** Change the drawing order among the elements around each one. */
  function reorder(listed: string[], order: NonNullable<Arrangement['order']>) {
    const holders = new Map<string | null, Set<string>>();
    for (const id of listed) {
      const holder = layout.parent(id);
      holders.set(holder, (holders.get(holder) ?? new Set()).add(id));
    }
    const { orderAfter } = editor().canvas;
    for (const [holder, moving] of holders) {
      const around = (
        holder === null ? reader.list() : childIds(holder)
      ).filter(id => layout.parent(id) === holder);
      const rank = new Map(around.map((id, i) => [id, i]));
      const before = around.sort((a, b) => {
        const [left, right] = [orderKey(a), orderKey(b)];
        return left < right
          ? -1
          : left > right
            ? 1
            : (rank.get(a) ?? 0) - (rank.get(b) ?? 0);
      });
      let next = before.filter(id => !moving.has(id));
      const chosen = before.filter(id => moving.has(id));
      if (order === 'front') {
        next.push(...chosen);
      } else if (order === 'back') {
        next.unshift(...chosen);
      } else {
        // Each one passes the nearest element that is not moving itself.
        const step = order === 'forward' ? -1 : 1;
        next = [...before];
        for (
          let i = order === 'forward' ? next.length - 2 : 1;
          i >= 0 && i < next.length;
          i += step
        ) {
          const j = i - step;
          if (moving.has(next[i]) && !moving.has(next[j])) {
            [next[i], next[j]] = [next[j], next[i]];
          }
        }
      }
      if (same(next, before)) {
        continue;
      }
      let last: string | null = null;
      next.forEach((id, i) => {
        const key = orderKey(id);
        const stays = !moving.has(id) && (last === null || key > last);
        if (stays) {
          last = key;
          return;
        }
        const limit = next
          .slice(i + 1)
          .filter(other => !moving.has(other))
          .map(orderKey)
          .find(other => last === null || other > last);
        last = orderAfter(last, limit ?? null);
        set(id, { index: last });
      });
    }
  }
  function ungroup(id: string) {
    if (reader.kindOf(id) !== 'group') {
      throw new PluginError('invalid', 'Not a group');
    }
    if (layout.connectors(id).length) {
      throw new PluginError(
        'conflict',
        'Disconnect the connectors of the group first'
      );
    }
    const holder = layout.parent(id);
    const children = childIds(id);
    children.forEach(child => layout.join(child, holder));
    layout.move(id, null);
    // Through the model, this would delete the elements as well.
    surface.elements.getValue()?.delete(id);
    layout.removed([id]);
  }
  function arrange(doc: object, elements: string[], input: Arrangement) {
    write(doc);
    const listed = parse(ids, elements);
    const change = parse(arrangement, input);
    if (new Set(listed).size !== listed.length) {
      throw new PluginError('invalid', 'Elements must be distinct');
    }
    for (const id of listed) {
      const kind = reader.kindOf(id);
      const holder = layout.parent(id);
      // Only its own lock can be taken off an element.
      const held =
        change.locked === undefined
          ? locked(id)
          : !!holder && layout.locked(holder);
      if (!kind || held) {
        throw new PluginError(
          kind ? 'read_only' : 'not_found',
          'Element missing or locked'
        );
      }
      if (mapNode(id)) {
        rejectMapNode();
      }
    }
    if (change.locked === false) {
      listed.forEach(id => set(id, { lockedBySelf: false }));
    }
    if (change.order) {
      reorder(listed, change.order);
    }
    let created: string | undefined;
    if (change.group) {
      created = insertGroup(listed);
    } else if (change.group === false) {
      listed.forEach(ungroup);
    }
    if (change.locked) {
      (created ? [created] : listed)
        .filter(id => reader.kindOf(id))
        .forEach(id => set(id, { lockedBySelf: true }));
    }
    return created;
  }

  function query(options: Query = {}) {
    guard();
    const { bounds, point, kinds, limit } = parse(querySchema, options);
    const wanted = kinds && new Set<Kind>(kinds);
    const within = ({ x, y, w, h }: ReturnType<typeof layout.box>) =>
      (!bounds ||
        (x <= bounds[0] + bounds[2] &&
          x + w >= bounds[0] &&
          y <= bounds[1] + bounds[3] &&
          y + h >= bounds[1])) &&
      (!point ||
        (x <= point[0] &&
          x + w >= point[0] &&
          y <= point[1] &&
          y + h >= point[1]));
    // The index does not know yet what the running transaction has moved.
    const touched = new Set(layout.touched());
    const known: { id: string }[] = point
      ? gfx.getElementByPoint(point[0], point[1], { all: true })
      : bounds
        ? gfx.grid.search({
            x: bounds[0],
            y: bounds[1],
            w: bounds[2],
            h: bounds[3],
          })
        : gfx.gfxElements;
    const models = known.filter(({ id }) => !touched.has(id));
    models.sort((a, b) => gfx.layer.compare(a as never, b as never));
    const found: { id: string; element: CanvasElement }[] = [];
    // Topmost first. New elements are in front of all others.
    for (const id of [
      ...[...touched]
        .filter(id => reader.kindOf(id) && within(layout.box(id)))
        .reverse(),
      ...models.map(({ id }) => id).reverse(),
    ]) {
      if (limit && found.length >= limit) {
        break;
      }
      const kind = reader.kindOf(id);
      if (!kind || (wanted && !wanted.has(kind))) {
        continue;
      }
      const value = reader.element(id);
      if (value) {
        found.push({ id, element: value });
      }
    }
    return found;
  }
  return {
    element,
    locked,
    elements(kind?: Kind) {
      guard();
      return reader.list(kind && new Set([kind]));
    },
    query,
    arrange,
    bounds() {
      guard();
      return gfx.gfxElements.map(({ id, elementBound: { x, y, w, h } }) => ({
        id,
        x,
        y,
        w,
        h,
      }));
    },
    blocks(flavour?: string) {
      guard();
      return layout.blockIds(flavour);
    },
    contains(id: string) {
      guard();
      return onSurface(id) || !!present(id);
    },
    insertElement,
    updateElement,
    checkUpdate,
    checkChildren,
    doomedBy,
    removeDoomed,
    removeElements,
    removeElement(doc: object, id: string, options?: Removal) {
      removeElements(doc, [id], options);
    },
    orderFrames(doc: object, frames: string[]) {
      write(doc);
      const listed = parse(ids, frames);
      if (new Set(listed).size !== listed.length) {
        throw new PluginError('invalid', 'Frames must be distinct');
      }
      for (const id of listed) {
        unlocked(id, !!block(id, 'affine:frame'));
      }
      layout.reorder(listed, (id, presentationIndex) =>
        setBlock(id, { presentationIndex })
      );
    },
    // Images are blocks as well. The adapter keeps their public shape apart.
    images: {
      check(id: string) {
        const found = !!block(id, 'affine:image');
        if (!found || locked(id)) {
          throw new PluginError(
            found ? 'read_only' : 'not_found',
            'Image missing, locked or moved'
          );
        }
      },
      insert(props: Record<string, unknown>) {
        const id = store.addBlock(
          'affine:image',
          { ...props, index: reserveIndex(gfx) },
          surface.id
        );
        layout.added(id, true);
        return id;
      },
      update(id: string, props: Record<string, unknown>) {
        setBlock(id, props);
        if ('xywh' in props) {
          layout.moved(id);
        }
      },
    },
  };
}
