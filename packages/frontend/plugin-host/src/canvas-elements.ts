import type { GfxController } from '@blocksuite/affine/std/gfx';
import type { Text } from '@blocksuite/affine/store';
import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';
import { z } from 'zod';

import { parse, PluginError } from './errors';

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
const frame = z
  .object({
    kind: z.literal('frame'),
    bounds,
    title: label.optional(),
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

// Keep native instances and their Yjs values inside the adapter. Only
// return fields we can safely round-trip through the public mutation API.
export function canvasElements(
  gfx: GfxController,
  guard: () => void,
  write: (doc: object) => void,
  locked: (id: string) => boolean,
  text: (value: string) => Text
) {
  if (!gfx.surface) {
    throw new PluginError('unavailable', 'Canvas surface unavailable');
  }
  const surface = gfx.surface;
  const store = gfx.doc;
  // Native indexes are updated by Yjs observers after commit. Consult the
  // current shared map as well, so a deleted endpoint cannot be reattached
  // and a just-created connector cannot be orphaned within the same edit.
  const present = (id: string) => surface.elements.getValue()?.has(id);
  const primitiveModel = (id: string) =>
    present(id) ? surface.getElementById(id) : null;
  const getFrame = (id: string) => {
    const model = store.getBlock(id)?.model;
    if (
      model?.flavour === 'affine:frame' &&
      store.getParent(id)?.id === surface.id
    ) {
      return model.props as {
        xywh: string;
        title: Text;
        childElementIds?: Record<string, boolean>;
      };
    }
    return undefined;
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
      const props = getFrame(id);
      if (props) {
        return frame.safeParse({
          kind: 'frame',
          bounds: JSON.parse(props.xywh),
          title: props.title.toString(),
        }).data;
      }
    } catch {
      // Ignore malformed geometry or incomplete shared elements.
    }
    return undefined;
  }
  function primitive(
    input: Exclude<Element, { kind: 'frame' }>,
    previous?: Element
  ) {
    if (input.kind === 'shape') {
      const props = {
        shapeType: input.shape,
        xywh: JSON.stringify(input.bounds),
      };
      return {
        ...props,
        ...(input.filled === undefined ? {} : { filled: input.filled }),
        ...(input.text === undefined ||
        (previous?.kind === 'shape' && previous.text === input.text)
          ? {}
          : { text: new Y.Text(input.text) }),
      };
    }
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
    const mode =
      input.mode ??
      (previous?.kind === 'connector' ? previous.mode : undefined) ??
      'straight';
    const changed =
      previous?.kind !== 'connector' ||
      previous.mode !== mode ||
      JSON.stringify([previous.source, previous.target]) !==
        JSON.stringify([input.source, input.target]);
    return {
      source: input.source,
      target: input.target,
      mode: modes.indexOf(mode),
      ...(changed ? { controllers: [] } : {}),
    };
  }
  const mutable = (id: string) => {
    const current = element(id);
    if (!current || locked(id)) {
      throw new PluginError(
        current ? 'read_only' : 'not_found',
        'Element missing, unsupported or locked'
      );
    }
    return current;
  };
  return {
    element,
    elements(kind?: Element['kind']) {
      guard();
      const ids = [
        ...surface.elementModels
          .filter(model => model.type === 'shape' || model.type === 'connector')
          .map(model => model.id),
        ...surface.children
          .filter(model => model.flavour === 'affine:frame')
          .map(model => model.id),
      ];
      return ids.filter(id => {
        const current = element(id);
        return current && (!kind || current.kind === kind);
      });
    },
    insertElement(doc: object, input: Element) {
      write(doc);
      const parsed = parse(schema, input);
      if (parsed.kind === 'frame') {
        const index = reserveIndex(gfx, true);
        return store.addBlock(
          'affine:frame',
          {
            xywh: JSON.stringify(parsed.bounds),
            title: text(parsed.title ?? ''),
            index,
            childElementIds: {},
          },
          surface.id
        );
      }
      return surface.addElement({
        type: parsed.kind,
        ...primitive(parsed),
        index: reserveIndex(gfx),
      });
    },
    updateElement(doc: object, id: string, input: Element) {
      write(doc);
      const parsed = parse(schema, input);
      const current = mutable(id);
      if (current.kind !== parsed.kind) {
        throw new PluginError('stale', 'Element kind changed');
      }
      if (parsed.kind === 'frame') {
        store.updateBlock(id, {
          xywh: JSON.stringify(parsed.bounds),
          ...(parsed.title === undefined ||
          (current.kind === 'frame' && current.title === parsed.title)
            ? {}
            : { title: text(parsed.title) }),
        });
      } else {
        surface.updateElement<Record<string, unknown>>(
          id,
          primitive(parsed, current)
        );
      }
    },
    removeElement(doc: object, id: string) {
      write(doc);
      const current = mutable(id);
      if (current.kind === 'frame') {
        if (Object.keys(getFrame(id)?.childElementIds ?? {}).length) {
          throw new PluginError(
            'conflict',
            'Move the frame contents before removing it'
          );
        }
        store.deleteBlock(id);
      } else {
        if (current.kind === 'shape') {
          for (const model of surface.elementModels) {
            if (model.type !== 'connector' || !present(model.id)) {
              continue;
            }
            const edge = model as typeof model & {
              source?: { id?: string };
              target?: { id?: string };
            };
            if (edge.source?.id === id || edge.target?.id === id) {
              throw new PluginError(
                'conflict',
                'Disconnect attached connectors first'
              );
            }
          }
        }
        surface.deleteElement(id);
      }
    },
  };
}
