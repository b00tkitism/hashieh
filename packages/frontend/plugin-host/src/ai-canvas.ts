import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';
import { z } from 'zod';

import { AIError } from './ai';
import type { AIEditPreview } from './ai-edits';
import { copyAIJson } from './ai-schema';
import { assertUnchanged } from './canvas-elements';
import { canvasFrames } from './canvas-frames';
import { type CanvasSource, same } from './canvas-model';
import type { CanvasTools } from './canvas-native';
import { type CanvasElement, color, patchSchema } from './canvas-schema';
import type { documentHandle } from './doc-handle';
import { parse } from './errors';

const key = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const coordinate = z.number().finite().min(-1_000_000).max(1_000_000);
const size = z.number().finite().positive().max(10_000);
const bounds = z.tuple([coordinate, coordinate, size, size]);
const position = z
  .tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
  .optional();
const reference = z.union([
  z.object({ key, position }).strict(),
  z.object({ id: z.string().min(1).max(256), position }).strict(),
]);
export const canvasShape = z
  .object({
    type: z.literal('canvas.shape'),
    key,
    shape: z.enum(['rect', 'ellipse', 'diamond', 'triangle']),
    bounds,
    text: z.string().max(2048).optional(),
    filled: z.boolean().optional(),
  })
  .strict();
export const canvasConnector = z
  .object({
    type: z.literal('canvas.connector'),
    key,
    source: reference,
    target: reference,
    mode: z.enum(['straight', 'orthogonal', 'curve']).optional(),
  })
  .strict();
const elementId = z.string().min(1).max(256);
const canvasFrame = z
  .object({
    type: z.literal('canvas.frame'),
    key,
    bounds,
    title: z.string().max(2048).optional(),
    fill: color.optional(),
    children: z
      .array(
        z.union([
          z.object({ key }).strict(),
          z.object({ id: elementId }).strict(),
        ])
      )
      .max(256)
      .optional(),
  })
  .strict();
// `canvas-schema` checks the values.
const canvasUpdate = z
  .object({
    type: z.literal('canvas.update'),
    id: elementId,
    expected: z.record(z.unknown()),
    patch: z.record(z.unknown()),
  })
  .strict();
const canvasRemove = z
  .object({
    type: z.literal('canvas.remove'),
    id: elementId,
    expected: z.record(z.unknown()),
    connectors: z.enum(['reject', 'remove']).optional(),
    contents: z.enum(['keep', 'remove']).optional(),
  })
  .strict();
export const canvasOperations = [
  canvasShape,
  canvasConnector,
  canvasFrame,
  canvasUpdate,
  canvasRemove,
] as const;
type AINewElement =
  | z.infer<typeof canvasShape>
  | z.infer<typeof canvasConnector>;
export type AICanvasOperation = z.infer<(typeof canvasOperations)[number]>;
export type AICanvasPreview = {
  shapes: {
    id: string;
    shape: string;
    bounds: [number, number, number, number];
    text: string;
    existing: boolean;
    rotate: number;
    filled: boolean;
  }[];
  connectors: {
    id: string;
    source: string;
    target: string;
    sourcePosition: [number, number];
    targetPosition: [number, number];
    mode: string;
  }[];
};

type Handle = ReturnType<typeof documentHandle>;
export type AICanvasTarget = {
  handle: Handle;
  /** The canvas that shows the note, or else the one in its store. */
  source(): CanvasSource | undefined;
  tools(): CanvasTools | undefined;
};

/** What else goes when these elements are removed. */
function removal(
  { canvas, blocks }: Handle,
  operations: z.infer<typeof canvasRemove>[]
) {
  const doomed = new Set<string>();
  const requested = new Map(operations.map(item => [item.id, item]));
  const all = blocks();
  const root = all.find(({ flavour }) => flavour === 'affine:page');
  const pageNote = root?.children.find(id => {
    const block = all.find(item => item.id === id);
    return (
      block?.flavour === 'affine:note' && block.props.displayMode !== 'edgeless'
    );
  });
  const visit = (id: string, options: (typeof operations)[number]) => {
    if (doomed.has(id)) {
      return;
    }
    if (canvas.locked(id)) {
      throw new AIError('permission_denied');
    }
    doomed.add(id);
    const element = canvas.element(id);
    if (element?.kind === 'group') {
      element.children.forEach(child => visit(child, options));
    } else if (element?.kind === 'frame') {
      const children = element.children ?? [];
      if (options.contents === 'remove') {
        children.forEach(child => visit(child, options));
      } else if (!options.contents && children.some(it => !requested.has(it))) {
        throw new AIError(
          'invalid_request',
          'A frame is not empty. Choose whether to keep or remove its contents.'
        );
      }
    }
    if (element?.kind === 'connector') {
      return;
    }
    for (const edge of canvas.elements('connector')) {
      const ends = canvas.element(edge);
      if (
        ends?.kind === 'connector' &&
        [ends.source, ends.target].some(end => 'id' in end && end.id === id)
      ) {
        if (options.connectors !== 'remove' && !requested.has(edge)) {
          throw new AIError(
            'invalid_request',
            'A connector ends at an element to remove. Remove it as well.'
          );
        }
        visit(edge, options);
      }
    }
  };
  for (const operation of operations) {
    if (operation.id === pageNote) {
      throw new AIError(
        'invalid_request',
        'This note holds the text of the page.'
      );
    }
    visit(operation.id, operation);
  }
  return [...doomed].sort();
}

/** Changes of elements that exist, and frames around new ones. */
function prepareElements(
  handle: Handle,
  operations: AICanvasOperation[],
  newIds: ReadonlyMap<string, string>
) {
  const { canvas } = handle;
  const frames = operations.filter(
    ({ type }) => type === 'canvas.frame'
  ) as z.infer<typeof canvasFrame>[];
  const updates = operations.filter(
    ({ type }) => type === 'canvas.update'
  ) as z.infer<typeof canvasUpdate>[];
  const removals = operations.filter(
    ({ type }) => type === 'canvas.remove'
  ) as z.infer<typeof canvasRemove>[];
  const changes: AIEditPreview['changes'] = [];
  const known = new Map<string, CanvasElement>();
  const read = (id: string) => {
    const element = canvas.element(id);
    if (!element) {
      throw new AIError('invalid_request', 'An element does not exist.');
    }
    if (canvas.locked(id)) {
      throw new AIError('permission_denied');
    }
    known.set(id, element);
    return element;
  };
  const targets = [...updates, ...removals].map(({ id }) => id);
  if (new Set(targets).size < targets.length) {
    throw new AIError('invalid_request', 'An element is named twice.');
  }
  // A frame can hold the ones before it.
  const keys = new Set(newIds.keys());
  for (const { key, title = '', bounds, children, fill } of frames) {
    for (const child of children ?? []) {
      if ('id' in child) {
        read(child.id);
      } else if (!keys.has(child.key)) {
        throw new AIError('invalid_request', 'A frame names an unknown key.');
      }
    }
    keys.add(key);
    changes.push({
      type: 'canvas.frame',
      target: key,
      before: null,
      after: copyAIJson(
        { kind: 'frame', title, bounds, children, fill },
        65_536
      ),
    });
  }
  const patches = updates.map(({ id, expected, patch }) => {
    const current = read(id);
    assertUnchanged(current, expected);
    const ends = Object.fromEntries(
      (['source', 'target'] as const).flatMap(name => {
        const end = patch[name] as { key?: unknown } | undefined;
        if (typeof end?.key !== 'string') {
          return [];
        }
        const { key, ...rest } = end as { key: string };
        const found = newIds.get(key);
        if (!found) {
          throw new AIError('invalid_request', 'A connector names no shape.');
        }
        return [[name, { ...rest, id: found }]];
      })
    );
    const checked = parse(patchSchema, { ...patch, ...ends });
    const merged: Record<string, unknown> = { ...current };
    for (const [name, value] of Object.entries(checked)) {
      if (['locked', 'parent'].includes(name) || value === undefined) {
        continue;
      }
      const before = merged[name];
      merged[name] =
        ['style', 'props'].includes(name) &&
        before &&
        typeof before === 'object'
          ? { ...before, ...(value as object) }
          : value;
    }
    if (checked.kind !== current.kind || same(merged, current)) {
      throw new AIError('invalid_request', 'An update changes nothing.');
    }
    changes.push({
      type: 'canvas.update',
      target: id,
      before: copyAIJson(current, 262_144, 32),
      after: copyAIJson(JSON.parse(JSON.stringify(merged)), 262_144, 32),
    });
    return { id, patch: checked };
  });
  for (const { id, expected } of removals) {
    assertUnchanged(read(id), expected);
  }
  const doomed = removals.length ? removal(handle, removals) : [];
  for (const id of doomed) {
    const element = known.get(id) ?? canvas.element(id);
    if (element) {
      known.set(id, element);
    }
    changes.push({
      type: 'canvas.remove',
      target: id,
      before: copyAIJson(element ?? null, 262_144, 32),
      after: null,
    });
  }
  return {
    changes,
    check() {
      for (const [id, element] of known) {
        if (!same(canvas.element(id), element)) {
          throw new AIError('conflict');
        }
        if (canvas.locked(id)) {
          throw new AIError('permission_denied');
        }
      }
      // Someone may have connected another element to one that goes.
      if (removals.length && !same(removal(handle, removals), doomed)) {
        throw new AIError('conflict');
      }
    },
    commit() {
      const ids = new Map(newIds);
      for (const { key, title, bounds, children, fill } of frames) {
        const id = canvas.insertElement(handle, {
          kind: 'frame',
          bounds,
          ...(title !== undefined && { title }),
          ...(fill !== undefined && { style: { fill } }),
          ...(children && {
            children: children.map(child =>
              'id' in child ? child.id : (ids.get(child.key) as string)
            ),
          }),
        });
        ids.set(key, id);
      }
      for (const { id, patch } of patches) {
        canvas.updateElement(handle, id, patch);
      }
      // Together, so that two of them can hold or join each other.
      const groups = new Map<string, z.infer<typeof canvasRemove>[]>();
      for (const item of removals) {
        const kind = JSON.stringify([item.connectors, item.contents]);
        groups.set(kind, [...(groups.get(kind) ?? []), item]);
      }
      for (const group of groups.values()) {
        const [{ connectors, contents }] = group;
        // The groups before can have taken some of these with them.
        const ids = group.map(({ id }) => id).filter(id => canvas.element(id));
        if (ids.length) {
          canvas.removeElements(handle, ids, { connectors, contents });
        }
      }
    },
  };
}

export function prepareAICanvas(
  target: AICanvasTarget,
  all: AICanvasOperation[]
) {
  if (!all.length) return undefined;
  const operations = all.filter(
    (operation): operation is AINewElement =>
      operation.type === 'canvas.shape' || operation.type === 'canvas.connector'
  );
  const resolve = () => {
    const gfx = target.source();
    const surface = gfx?.surface;
    const elements = surface?.elements.getValue();
    return gfx &&
      surface &&
      surface.store === gfx.doc &&
      elements instanceof Y.Map &&
      elements.doc === gfx.doc.spaceDoc &&
      typeof surface.createElementData === 'function'
      ? { gfx, surface, elements }
      : undefined;
  };
  const found = resolve();
  if (!found) {
    throw new AIError('unavailable');
  }
  const { gfx, surface, elements } = found;
  const aliases = new Map<string, { id: string; operation: AINewElement }>();
  for (const operation of operations) {
    if (aliases.has(operation.key)) throw new AIError('invalid_request');
    if (
      operation.type === 'canvas.shape' &&
      operation.text !== undefined &&
      !operation.text.isWellFormed()
    ) {
      throw new AIError('invalid_request');
    }
    aliases.set(operation.key, { id: crypto.randomUUID(), operation });
  }
  if (
    new Set(all.flatMap(item => ('key' in item ? item.key : []))).size <
    all.filter(item => 'key' in item).length
  ) {
    throw new AIError('invalid_request');
  }
  const endpointModels = new Map<string, unknown>();
  const preview: AICanvasPreview = { shapes: [], connectors: [] };
  const changes: AIEditPreview['changes'] = [];
  const prepared: { id: string; data: Y.Map<unknown> }[] = [];
  const resolveEndpoint = (
    endpoint: z.infer<typeof reference>,
    fallback: [number, number]
  ) => {
    if ('key' in endpoint) {
      const target = aliases.get(endpoint.key);
      if (!target || target.operation.type !== 'canvas.shape')
        throw new AIError('invalid_request');
      return { id: target.id, position: endpoint.position ?? fallback };
    }
    const model = surface.getElementById(endpoint.id);
    if (
      !elements.has(endpoint.id) ||
      !model ||
      model.type !== 'shape' ||
      model.isLocked()
    ) {
      throw new AIError('permission_denied');
    }
    if (!endpointModels.has(endpoint.id)) {
      const geometry = bounds.safeParse(JSON.parse(model.xywh));
      if (!geometry.success) throw new AIError('invalid_request');
      const props = model.yMap;
      const shape = props.get('shapeType');
      const text = props.get('text');
      const rotate = props.get('rotate') ?? 0;
      const filled = props.get('filled') ?? false;
      if (
        typeof shape !== 'string' ||
        !['rect', 'ellipse', 'diamond', 'triangle'].includes(shape) ||
        (text !== undefined && !(text instanceof Y.Text)) ||
        (text instanceof Y.Text && text.length > 2048) ||
        typeof rotate !== 'number' ||
        !Number.isFinite(rotate) ||
        Math.abs(rotate) > 1_000_000 ||
        typeof filled !== 'boolean'
      ) {
        throw new AIError('invalid_request');
      }
      endpointModels.set(endpoint.id, model.yMap);
      preview.shapes.push({
        id: endpoint.id,
        shape,
        bounds: geometry.data,
        text: text instanceof Y.Text ? text.toString() : '',
        existing: true,
        rotate,
        filled,
      });
    }
    return { id: endpoint.id, position: endpoint.position ?? fallback };
  };
  const stage = new Y.Doc();
  let index = gfx.layer.generateIndex();
  try {
    for (const item of aliases.values()) {
      const operation = item.operation;
      let properties: Record<string, unknown> & { type: string };
      if (operation.type === 'canvas.shape') {
        properties = {
          type: 'shape',
          shapeType: operation.shape,
          xywh: JSON.stringify(operation.bounds),
          text: new Y.Text(operation.text ?? ''),
          filled: operation.filled ?? false,
          index,
        };
        preview.shapes.push({
          id: item.id,
          shape: operation.shape,
          bounds: operation.bounds,
          text: operation.text ?? '',
          existing: false,
          rotate: 0,
          filled: operation.filled ?? false,
        });
      } else {
        const source = resolveEndpoint(operation.source, [1, 0.5]);
        const target = resolveEndpoint(operation.target, [0, 0.5]);
        if (source.id === target.id) throw new AIError('invalid_request');
        const mode = operation.mode ?? 'straight';
        properties = {
          type: 'connector',
          source,
          target,
          mode: ['straight', 'orthogonal', 'curve'].indexOf(mode),
          controllers: [],
          index,
        };
        preview.connectors.push({
          id: item.id,
          source: source.id,
          target: target.id,
          sourcePosition: source.position as [number, number],
          targetPosition: target.position as [number, number],
          mode,
        });
      }
      const data = surface.createElementData(properties, item.id);
      if (data.doc) throw new AIError('conflict');
      stage.getMap<Y.Map<unknown>>('elements').set(item.id, data);
      const after = copyAIJson(
        JSON.parse(JSON.stringify(data.toJSON())),
        32_768
      );
      changes.push({ target: item.id, before: null, after });
      prepared.push({ id: item.id, data: data.clone() });
      index = generateKeyBetween(index, null);
    }
  } finally {
    stage.destroy();
  }
  const existing = prepareElements(
    target.handle,
    all,
    new Map([...aliases].map(([key, { id }]) => [key, id]))
  );
  changes.push(...existing.changes);
  // The user can switch the view, or close the note, before they answer.
  const check = () => {
    const now = resolve();
    if (!now || now.elements !== elements) {
      throw new AIError('conflict');
    }
    for (const [id, data] of endpointModels) {
      const current = now.surface.getElementById(id);
      if (!elements.has(id) || current?.yMap !== data || current?.isLocked())
        throw new AIError('conflict');
    }
    for (const item of prepared) {
      if (
        elements.has(item.id) ||
        now.gfx.getElementById(item.id) ||
        item.data.doc
      )
        throw new AIError('conflict');
    }
    existing.check();
    return now;
  };
  check();
  return {
    ...(operations.length ? { preview } : {}),
    changes,
    check: () => void check(),
    commit() {
      const now = check();
      for (const item of prepared) elements.set(item.id, item.data);
      if (prepared.length) {
        // The editor would do this after the transaction, as another Undo step.
        const frames = canvasFrames(now.gfx, target.tools);
        for (const item of prepared) frames.added(item.id, false);
      }
      existing.commit();
    },
  };
}
