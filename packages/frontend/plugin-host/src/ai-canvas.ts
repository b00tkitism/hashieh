import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';
import { z } from 'zod';

import { AIError } from './ai';
import type { AIEditPreview } from './ai-edits';
import { copyAIJson } from './ai-schema';
import { canvasFrames } from './canvas-frames';
import type { WorkspaceBinding } from './workspace';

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
export type AICanvasOperation =
  | z.infer<typeof canvasShape>
  | z.infer<typeof canvasConnector>;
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

export function prepareAICanvas(
  binding: WorkspaceBinding,
  editor: EditorHost,
  operations: AICanvasOperation[]
) {
  if (!operations.length) return undefined;
  const root = editor.querySelector<HTMLElement & { gfx: GfxController }>(
    'affine-edgeless-root'
  );
  const gfx = root?.gfx;
  const surface = gfx?.surface;
  const elements = surface?.elements.getValue();
  if (
    binding.view?.()?.mode !== 'edgeless' ||
    !root?.isConnected ||
    !gfx ||
    !surface ||
    gfx.doc !== editor.store ||
    surface.store !== editor.store ||
    !(elements instanceof Y.Map) ||
    elements.doc !== editor.store.spaceDoc ||
    typeof surface.createElementData !== 'function'
  ) {
    throw new AIError('unavailable');
  }
  const aliases = new Map<
    string,
    { id: string; operation: AICanvasOperation }
  >();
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
  const endpointModels = new Map<string, object>();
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
      endpointModels.set(endpoint.id, model);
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
  const frames = canvasFrames(
    gfx,
    () => binding.editor?.(editor.store.spaceDoc)?.canvas
  );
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
  const check = () => {
    if (
      binding.view?.()?.mode !== 'edgeless' ||
      binding.view?.()?.host !== editor ||
      !root.isConnected ||
      editor.querySelector('affine-edgeless-root') !== root ||
      root.gfx !== gfx ||
      gfx.surface !== surface ||
      gfx.doc !== editor.store ||
      surface.elements.getValue() !== elements ||
      editor.store.readonly
    ) {
      throw new AIError('conflict');
    }
    for (const [id, model] of endpointModels) {
      const current = surface.getElementById(id);
      if (!elements.has(id) || current !== model || current.isLocked())
        throw new AIError('conflict');
    }
    for (const item of prepared) {
      if (elements.has(item.id) || gfx.getElementById(item.id) || item.data.doc)
        throw new AIError('conflict');
    }
  };
  check();
  return {
    preview,
    changes,
    check,
    commit() {
      for (const item of prepared) elements.set(item.id, item.data);
      // The editor would do this after the transaction, as another Undo step.
      for (const item of prepared) frames.added(item.id, false);
    },
  };
}
