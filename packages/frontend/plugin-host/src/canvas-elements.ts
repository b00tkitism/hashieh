import type { GfxController } from '@blocksuite/affine/std/gfx';
import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';
import { z } from 'zod';

import type { ActiveEditor } from './block-access';
import { canvasFrames } from './canvas-frames';
import { parse, PluginError } from './errors';
import { updateText } from './text-diff';

const coordinate = z.number().finite();
const size = coordinate.positive();
const bounds = z.tuple([coordinate, coordinate, size, size]);
const label = z.string().max(16384);
const shape = z
  .object({
    kind: z.literal('shape'),
    shape: z.enum(['rect', 'ellipse', 'diamond', 'triangle']),
    bounds,
    text: label.optional(),
    filled: z.boolean().optional(),
  })
  .strict();
const ids = z.array(z.string().min(1));
const frame = z
  .object({
    kind: z.literal('frame'),
    bounds,
    title: label.optional(),
    children: ids.optional(),
  })
  .strict();
const vertex = z
  .object({
    id: z.string().min(1),
    position: z
      .tuple([coordinate.min(0).max(1), coordinate.min(0).max(1)])
      .optional(),
  })
  .strict();
const modes = ['straight', 'orthogonal', 'curve'] as const;
const connector = z
  .object({
    kind: z.literal('connector'),
    source: vertex,
    target: vertex,
    mode: z.enum(modes).optional(),
  })
  .strict();
const schema = z.discriminatedUnion('kind', [shape, frame, connector]);
type Element = z.infer<typeof schema>;
const patchSchema = z.discriminatedUnion('kind', [
  shape.partial().required({ kind: true }),
  frame
    .extend({ moveContents: z.boolean().optional() })
    .partial()
    .required({ kind: true }),
  connector.partial().required({ kind: true }),
]);
type Patch = z.infer<typeof patchSchema>;
const removal = z
  .object({
    connectors: z.enum(['reject', 'remove']).optional(),
    contents: z.enum(['keep', 'remove']).optional(),
  })
  .strict();
type Removal = z.infer<typeof removal>;

const layerRange = Symbol('plugin layers');

// The layer manager only sees the new models after the outer Yjs transaction
// commits. Share reservations between images, primitives and frames until then.
export function reserveIndex(gfx: GfxController, behind = false) {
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

const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

// Keep native instances and their Yjs values inside the adapter. Only
// return fields we can safely round-trip through the public mutation API.
export function canvasElements(
  gfx: GfxController,
  guard: () => void,
  write: (doc: object) => void,
  editor: () => Pick<ActiveEditor, 'Text' | 'canvas'>
) {
  if (!gfx.surface) {
    throw new PluginError('unavailable', 'Canvas surface unavailable');
  }
  const surface = gfx.surface;
  const store = gfx.doc;
  const blocks = store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  const layout = canvasFrames(gfx, () => editor().canvas);
  // Native indexes and block models are updated by Yjs observers after commit.
  // Consult the shared maps as well, so a deleted endpoint cannot be reattached
  // and a new image or frame can be edited by the code that inserted it.
  const present = (id: string) => surface.elements.getValue()?.has(id);
  const primitiveModel = (id: string) =>
    present(id) ? surface.getElementById(id) : null;
  const onSurface = (id: string) => store.getParent(id)?.id === surface.id;
  const block = (id: string, flavour: string) => {
    const value = blocks.get(id);
    return value?.get('sys:flavour') === flavour && onSurface(id)
      ? value
      : undefined;
  };
  const locked = (id: string) => {
    guard();
    return layout.locked(id);
  };
  function element(id: string): Element | undefined {
    guard();
    const model = primitiveModel(id);
    try {
      if (model?.type === 'shape') {
        const native = model as typeof model & {
          shapeType: string;
          text?: Y.Text;
          filled: boolean;
        };
        return shape.safeParse({
          kind: 'shape',
          shape: native.shapeType,
          bounds: JSON.parse(model.xywh),
          text: native.text?.toString() ?? '',
          filled: native.filled,
        }).data;
      }
      if (model?.type === 'connector') {
        const native = model as typeof model & {
          source: unknown;
          target: unknown;
          mode: number;
        };
        const edge = connector.safeParse({
          kind: 'connector',
          source: native.source,
          target: native.target,
          mode: modes[native.mode],
        }).data;
        if (
          edge?.mode &&
          edge.source.id !== edge.target.id &&
          primitiveModel(edge.source.id)?.type === 'shape' &&
          primitiveModel(edge.target.id)?.type === 'shape'
        ) {
          return edge;
        }
        return undefined;
      }
      const props = block(id, 'affine:frame');
      if (props) {
        return frame.safeParse({
          kind: 'frame',
          bounds: JSON.parse(String(props.get('prop:xywh'))),
          title: String(props.get('prop:title')),
          children: layout.children(id),
        }).data;
      }
    } catch {
      // Ignore malformed geometry or incomplete shared elements.
    }
    return undefined;
  }
  function edgeProps(
    input: Extract<Element, { kind: 'connector' }>,
    previous?: Element
  ) {
    if (input.source.id === input.target.id) {
      throw new PluginError('invalid', 'Connector endpoints must be distinct');
    }
    for (const end of [input.source, input.target]) {
      if (locked(end.id) || primitiveModel(end.id)?.type !== 'shape') {
        throw new PluginError(
          primitiveModel(end.id)?.type === 'shape' ? 'read_only' : 'not_found',
          'Connector requires two unlocked shapes on this canvas'
        );
      }
    }
    const mode = input.mode ?? 'straight';
    const { source, target } = input;
    const changed =
      previous?.kind !== 'connector' ||
      previous.mode !== mode ||
      !same([previous.source, previous.target], [source, target]);
    return changed
      ? { source, target, mode: modes.indexOf(mode), controllers: [] }
      : {};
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
    return current as Element;
  };
  // A block has no model until the transaction that inserts it has ended.
  function setBlock(id: string, props: Record<string, unknown>) {
    if (!Object.keys(props).length) {
      return;
    }
    if (layout.fresh(id)) {
      const value = blocks.get(id);
      for (const [key, item] of Object.entries(props)) {
        value?.set('prop:' + key, item);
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
  const childIds = (id: string): string[] => {
    const model = primitiveModel(id);
    return blocks.get(id)?.get('sys:flavour') === 'affine:frame'
      ? layout.children(id)
      : model && 'childIds' in model
        ? (model.childIds as string[]).filter(
            child => present(child) || blocks.has(child)
          )
        : [];
  };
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
  function updateFrame(
    id: string,
    patch: Extract<Patch, { kind: 'frame' }>,
    current: Extract<Element, { kind: 'frame' }>
  ) {
    const { children, title } = patch;
    if (children) {
      checkChildren(children, id);
      const next = new Set(children);
      if (
        layout.children(id).some(child => !next.has(child) && locked(child))
      ) {
        throw new PluginError('read_only', 'Frame contents are locked');
      }
    }
    const [x, y] = patch.bounds
      ? [
          patch.bounds[0] - current.bounds[0],
          patch.bounds[1] - current.bounds[1],
        ]
      : [0, 0];
    const move = !!patch.moveContents && !!(x || y);
    if (move) {
      // What a new list leaves out stays where it is.
      const listed = children ?? childIds(id);
      if ([...listed, ...contents(...listed)].some(locked)) {
        throw new PluginError('read_only', 'Frame contents are locked');
      }
    }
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
    if (patch.bounds && !same(patch.bounds, current.bounds)) {
      setBlock(id, { xywh: JSON.stringify(patch.bounds) });
      if (move) {
        shift(contents(id), x, y);
      }
      layout.moved(id);
    }
  }
  function checkExpected(current: Element, expected: Element) {
    const known = current as Record<string, unknown>;
    for (const [key, value] of Object.entries(parse(schema, expected))) {
      const equal =
        key === 'children'
          ? same(
              [...(value as string[])].sort(),
              [...(known[key] as string[])].sort()
            )
          : same(value, known[key]);
      if (!equal) {
        throw new PluginError('stale', 'Element changed');
      }
    }
  }
  function removeElements(
    doc: object,
    elements: string[],
    options: Removal = {}
  ) {
    write(doc);
    const requested = new Set(parse(ids, elements));
    const { connectors = 'reject', contents: inner } = parse(removal, options);
    const doomed = new Set<string>();
    // Check everything before the first change.
    const visit = (id: string, named: boolean) => {
      if (doomed.has(id)) {
        return;
      }
      const type = primitiveModel(id)?.type;
      const isFrame = !!block(id, 'affine:frame');
      unlocked(
        id,
        named
          ? type === 'connector' ||
              isFrame ||
              !!block(id, 'affine:image') ||
              !!element(id)
          : !!type || blocks.has(id)
      );
      const map = mapNode(id);
      if (map && !doomed.has(map)) {
        rejectMapNode();
      }
      doomed.add(id);
      if (!isFrame || inner === 'remove') {
        childIds(id).forEach(child => visit(child, false));
      } else if (!inner && childIds(id).some(child => !requested.has(child))) {
        throw new PluginError(
          'conflict',
          'The frame is not empty. Choose whether to keep or remove its contents'
        );
      }
    };
    requested.forEach(id => visit(id, true));
    // Removing a connector can empty a group, and other connectors can end at
    // that group. This loop also visits what it adds.
    for (const id of doomed) {
      // The editor deletes a group that has lost its last element, but only
      // after this transaction.
      const holder = layout.parent(id);
      if (
        holder &&
        primitiveModel(holder)?.type === 'group' &&
        childIds(holder).every(child => doomed.has(child))
      ) {
        doomed.add(holder);
      }
      for (const edge of layout.connectors(id)) {
        if (doomed.has(edge)) {
          continue;
        }
        if (connectors === 'reject') {
          throw new PluginError(
            'conflict',
            'Disconnect attached connectors first, or remove them as well'
          );
        }
        unlocked(edge, true);
        doomed.add(edge);
      }
    }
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
  return {
    element,
    locked,
    elements(kind?: Element['kind']) {
      guard();
      const ids = [
        ...surface.elementModels
          .filter(model => model.type === 'shape' || model.type === 'connector')
          .map(model => model.id),
        ...layout.frames(),
      ];
      return ids.filter(id => {
        const current = element(id);
        return current && (!kind || current.kind === kind);
      });
    },
    blocks(flavour?: string) {
      guard();
      return layout.blockIds(flavour);
    },
    contains(id: string) {
      guard();
      return onSurface(id) || !!present(id);
    },
    insertElement(doc: object, input: Element) {
      write(doc);
      const parsed = parse(schema, input);
      if (parsed.kind === 'frame') {
        const { children } = parsed;
        if (children) {
          checkChildren(children);
        }
        const id = store.addBlock(
          'affine:frame',
          {
            xywh: JSON.stringify(parsed.bounds),
            title: new (editor().Text)(parsed.title ?? ''),
            index: reserveIndex(gfx, true),
            presentationIndex: layout.nextOrder(),
            childElementIds: {},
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
      const props =
        parsed.kind === 'connector'
          ? edgeProps(parsed)
          : {
              shapeType: parsed.shape,
              xywh: JSON.stringify(parsed.bounds),
              ...(parsed.filled === undefined ? {} : { filled: parsed.filled }),
              ...(parsed.text === undefined
                ? {}
                : { text: new Y.Text(parsed.text) }),
            };
      const id = surface.addElement({
        type: parsed.kind,
        ...props,
        index: reserveIndex(gfx),
      });
      layout.added(id, false);
      return id;
    },
    updateElement(doc: object, id: string, input: Patch, expected?: Element) {
      write(doc);
      const patch = parse(patchSchema, input);
      const current = mutable(id);
      if (current.kind !== patch.kind) {
        throw new PluginError('stale', 'Element kind changed');
      }
      if (expected !== undefined) {
        checkExpected(current, expected);
      }
      // Write only what differs. A value sent back unchanged would compete
      // with another person's edit of the same field.
      if (patch.kind === 'frame' && current.kind === 'frame') {
        updateFrame(id, patch, current);
        return;
      }
      if (patch.kind === 'connector' && current.kind === 'connector') {
        const props = edgeProps(
          {
            kind: 'connector',
            source: patch.source ?? current.source,
            target: patch.target ?? current.target,
            mode: patch.mode ?? current.mode,
          },
          current
        );
        if (Object.keys(props).length) {
          surface.updateElement<Record<string, unknown>>(id, props);
          layout.moved(id);
        }
        return;
      }
      if (patch.kind !== 'shape' || current.kind !== 'shape') {
        return;
      }
      const props: Record<string, unknown> = {};
      if (patch.shape && patch.shape !== current.shape) {
        props.shapeType = patch.shape;
      }
      if (patch.bounds && !same(patch.bounds, current.bounds)) {
        props.xywh = JSON.stringify(patch.bounds);
      }
      if (patch.filled !== undefined && patch.filled !== current.filled) {
        props.filled = patch.filled;
      }
      if (patch.text !== undefined && patch.text !== current.text) {
        const text = surface.elements.getValue()?.get(id)?.get('text');
        if (text instanceof Y.Text) {
          updateText(text, patch.text);
        } else {
          props.text = new Y.Text(patch.text);
        }
      }
      if (Object.keys(props).length) {
        surface.updateElement(id, props);
        if (props.xywh || props.shapeType) {
          layout.moved(id, !!props.xywh);
        }
      }
    },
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
