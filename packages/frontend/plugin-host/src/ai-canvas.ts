import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';
import { z } from 'zod';

import { AIError } from './ai';
import type { AIEditPreview } from './ai-edits';
import { copyAIJson } from './ai-schema';
import { assertUnchanged, type canvasElements } from './canvas-elements';
import { canvasFrames } from './canvas-frames';
import { type CanvasSource, same } from './canvas-model';
import type { CanvasTools } from './canvas-native';
import {
  type CanvasElement,
  color,
  type Patch,
  patchSchema,
} from './canvas-schema';
import type { documentHandle } from './doc-handle';
import { parse, PluginError } from './errors';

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
  /** What the methods of the canvas check, without writing anything. */
  rules(): Pick<
    ReturnType<typeof canvasElements>,
    'checkUpdate' | 'checkChildren' | 'doomedBy' | 'removeDoomed'
  >;
  /** Whether other operations of the plan change the blocks of an element. */
  isEdited(id: string): boolean;
  /**
   * What a block holds that goes with the canvas, without what the plan moves
   * out of it. From then on, a change of it ends the proposal.
   */
  removedBlock(id: string): Record<string, unknown> | undefined;
};
type Removal = z.infer<typeof canvasRemove>;

/** Nobody else is in the way here: the plan itself cannot work like that. */
function planned<T>(check: () => T) {
  try {
    return check();
  } catch (error) {
    if (error instanceof PluginError && error.code === 'conflict') {
      throw new AIError('invalid_request', error.message, { cause: error });
    }
    throw error;
  }
}

const idOf = (end?: object) =>
  end && 'id' in end ? (end.id as string) : undefined;

/** Changes of elements that exist, and frames around new ones. */
function prepareElements(
  { handle, rules, isEdited, removedBlock }: AICanvasTarget,
  operations: AICanvasOperation[],
  newIds: ReadonlyMap<string, string>,
  /** Elements that new connectors join. */
  joined: string[]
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
  ) as Removal[];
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
    const given: Patch = parse(patchSchema, { ...patch, ...ends });
    const before = current as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...before };
    // Only what differs. Other steps of the plan can change the rest first,
    // such as the blocks of a note.
    const checked: Record<string, unknown> = { kind: given.kind };
    for (const [name, value] of Object.entries(given)) {
      if (value === undefined) {
        continue;
      }
      const old = before[name];
      const next =
        ['style', 'props'].includes(name) && old && typeof old === 'object'
          ? { ...old, ...(value as object) }
          : value;
      if (same(next, old)) {
        continue;
      }
      checked[name] = value;
      if (!['locked', 'parent'].includes(name)) {
        merged[name] = next;
      }
    }
    if (given.kind !== current.kind || same(merged, current)) {
      throw new AIError('invalid_request', 'An update changes nothing.');
    }
    // Its blocks are the element. With another line, it is a note.
    if (current.kind === 'custom' && isEdited(id)) {
      throw new AIError(
        'invalid_request',
        'Change an element of a plugin with canvas.update alone.'
      );
    }
    return {
      id,
      current,
      merged,
      patch: checked as Patch,
      added: Object.keys(ends),
    };
  });
  const patchOf = new Map(patches.map(({ id, patch }) => [id, patch]));
  for (const { id, expected } of removals) {
    assertUnchanged(read(id), expected);
  }
  const removal = () =>
    removals.length
      ? [
          ...rules().doomedBy(
            new Map(
              removals.map(({ id, connectors, contents }) => [
                id,
                { connectors, contents },
              ])
            ),
            patchOf
          ),
        ]
      : [];
  const doomed = planned(removal);
  /** Elements that the plan builds on cannot go with the same plan. */
  const assertStays = (ids: string[]) => {
    if (ids.some(id => doomed.includes(id))) {
      throw new AIError(
        'invalid_request',
        'The plan uses an element that it removes.'
      );
    }
  };
  assertStays([...joined, ...patchOf.keys()]);
  // A frame can hold the ones before it.
  const keys = new Set(newIds.keys());
  for (const { key, title = '', bounds, children, fill } of frames) {
    const existing = (children ?? []).flatMap(child =>
      'id' in child ? child.id : []
    );
    const added = (children ?? []).flatMap(child =>
      'key' in child ? child.key : []
    );
    existing.forEach(read);
    planned(() => existing.length && rules().checkChildren(existing));
    assertStays(existing);
    if (!added.every(key => keys.has(key))) {
      throw new AIError('invalid_request', 'A frame names an unknown key.');
    }
    if (new Set(added).size < added.length) {
      throw new AIError('invalid_request', 'A frame names a key twice.');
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
  const checkUpdate = (id: string, patch: Patch, added: string[]) => {
    if (patch.kind === 'connector') {
      const { source, target } = patch;
      if (added.length > 1 && idOf(source) === idOf(target)) {
        throw new AIError(
          'invalid_request',
          'Connector endpoints must be distinct.'
        );
      }
      assertStays([source, target].flatMap(end => idOf(end) ?? []));
    } else if (patch.kind === 'frame' || patch.kind === 'group') {
      assertStays(patch.children ?? []);
    }
    // The new shapes are not there yet. They can be connected.
    const free = Object.fromEntries(added.map(name => [name, { at: [0, 0] }]));
    planned(() => rules().checkUpdate(id, { ...patch, ...free } as Patch));
  };
  for (const { id, current, merged, patch, added } of patches) {
    checkUpdate(id, patch, added);
    changes.push({
      type: 'canvas.update',
      target: id,
      before: copyAIJson(current, 1_048_576, 32),
      after: copyAIJson(JSON.parse(JSON.stringify(merged)), 1_048_576, 32),
    });
  }
  for (const id of doomed) {
    const element = known.get(id) ?? canvas.element(id);
    if (element) {
      known.set(id, element);
    }
    // A mind map already shows its nodes.
    const holder = element && 'parent' in element && element.parent;
    if (holder && known.get(holder)?.kind === 'mindmap') {
      continue;
    }
    // A note lists the IDs of its blocks, and other blocks of the editor only
    // have a type. The user has to see the text that goes.
    const block = element?.kind === 'frame' ? undefined : removedBlock(id);
    const { children } = block ?? {};
    changes.push({
      type: 'canvas.remove',
      target: id,
      before: copyAIJson(
        element
          ? {
              ...element,
              ...(['unsupported', 'attachment', 'embed'].includes(element.kind)
                ? block
                : {}),
              ...(children ? { children } : {}),
            }
          : (block ?? null),
        1_048_576,
        32
      ),
      after: null,
    });
  }
  return {
    changes,
    doomed,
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
      if (!same(removal().sort(), doomed.toSorted())) {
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
      // These are all that go, and the user has seen them.
      if (doomed.length) {
        rules().removeDoomed(new Set(doomed));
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
    target,
    all,
    new Map([...aliases].map(([key, { id }]) => [key, id])),
    [...endpointModels.keys()]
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
    /** The IDs of all elements that go. */
    removed: existing.doomed,
    check: () => void check(),
    /**
     * Call `check` before the first change of the plan. It would fail here,
     * after the plan has changed the blocks of a note.
     */
    commit() {
      const now = resolve();
      if (!now) {
        throw new AIError('conflict');
      }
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
