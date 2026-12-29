import type { GfxModel, SurfaceBlockModel } from '@blocksuite/affine/std/gfx';
import type { Store } from '@blocksuite/affine/store';
import { generateKeyBetween } from 'fractional-indexing';
import * as Y from 'yjs';

import type { CustomElements } from './canvas-custom';
import type { CanvasFrames } from './canvas-frames';
import type { Box } from './canvas-native';
import {
  arrows,
  attachmentInfo,
  type Bounds,
  type CanvasElement,
  color,
  embedFlavour,
  type Kind,
  layouts,
  type MapNode,
  modes,
  type Style,
  type Vertex,
} from './canvas-schema';

type Point = [number, number];
type Search = (area: Box, options?: { strict?: boolean }) => { id: string }[];

/**
 * What the canvas operations need of a note: a mounted editor has it, and
 * `storeCanvas` provides it for a note that is only loaded.
 */
export type CanvasSource = {
  doc: Store;
  surface: SurfaceBlockModel | null;
  gfxElements: GfxModel[];
  getElementById(id: string): unknown;
  getElementByPoint(x: number, y: number, options: { all: true }): GfxModel[];
  layer: {
    generateIndex(behind?: boolean): string;
    compare(a: GfxModel, b: GfxModel): number;
  };
  grid: { search: Search };
};

const overlaps = (a: Box, b: Box) =>
  a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
const holds = (a: Box, b: Box) =>
  b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h;

/** The canvas of a note without an editor. It has no index, so it scans. */
export function storeCanvas(store: Store): CanvasSource {
  const surface = () =>
    (store.getModelsByFlavour('affine:surface')[0] ??
      null) as SurfaceBlockModel | null;
  const models = () => {
    const current = surface();
    const blocks = [
      ...(current?.children ?? []),
      ...(store.root?.children.filter(
        ({ flavour }) => flavour === 'affine:note'
      ) ?? []),
    ];
    return [
      ...blocks.filter(block => !block.isUnknown),
      ...(current?.elementModels ?? []),
    ] as unknown as GfxModel[];
  };
  const index = (model: GfxModel) => model.index;
  return {
    doc: store,
    get surface() {
      return surface();
    },
    get gfxElements() {
      return models();
    },
    getElementById: id =>
      surface()?.getElementById(id) ?? store.getModelById(id) ?? null,
    getElementByPoint: (x, y) =>
      models().filter(model =>
        overlaps(model.elementBound, { x: x - 5, y: y - 5, w: 10, h: 10 })
      ),
    layer: {
      generateIndex(behind) {
        const keys = models().map(index).sort();
        return behind
          ? generateKeyBetween(null, keys[0] ?? null)
          : generateKeyBetween(keys.at(-1) ?? null, null);
      },
      compare: (a, b) =>
        index(a) < index(b) ? -1 : index(a) > index(b) ? 1 : 0,
    },
    grid: {
      search: (area, options) =>
        models().filter(({ elementBound }) =>
          (options?.strict ? holds : overlaps)(area, elementBound)
        ),
    },
  };
}

const native = {
  shape: {
    fill: 'fillColor',
    stroke: 'strokeColor',
    strokeWidth: 'strokeWidth',
    strokeStyle: 'strokeStyle',
    radius: 'radius',
    color: 'color',
    fontSize: 'fontSize',
    textAlign: 'textAlign',
  },
  text: { color: 'color', fontSize: 'fontSize', textAlign: 'textAlign' },
  brush: { stroke: 'color', strokeWidth: 'lineWidth' },
  highlighter: { stroke: 'color', strokeWidth: 'lineWidth' },
  'edgeless-text': { color: 'color', textAlign: 'textAlign' },
  connector: {
    stroke: 'stroke',
    strokeWidth: 'strokeWidth',
    strokeStyle: 'strokeStyle',
  },
  frame: { fill: 'background' },
  note: { fill: 'background' },
} as const satisfies Partial<
  Record<Kind, Partial<Record<keyof Style, string>>>
>;
export type Styled = keyof typeof native;
const labelStyle = ['color', 'fontSize', 'textAlign'] as const;

/** A native colour as plugins may know it, or nothing if it is unknown. */
function publicColor(stored: unknown) {
  // Blocks keep an object as a shared map, canvas elements as a plain value.
  const value: unknown = stored instanceof Y.Map ? stored.toJSON() : stored;
  const normal = (value as { normal?: unknown } | undefined)?.normal ?? value;
  const { data } = color.safeParse(normal);
  return typeof data === 'object'
    ? { light: data.light, dark: data.dark }
    : data;
}

function publicStyle(value: unknown, key: string) {
  if (key === 'fill' || key === 'stroke' || key === 'color') {
    return publicColor(value);
  }
  return typeof value === 'number' || typeof value === 'string'
    ? value
    : undefined;
}

/** The style of a native element. What the SDK has no name for is left out. */
export function readStyle(kind: Styled, get: (key: string) => unknown): Style {
  const style: Record<string, unknown> = {};
  const add = (key: string, value: unknown) => {
    const known = publicStyle(value, key);
    if (known !== undefined) {
      style[key] = known;
    }
  };
  for (const [key, name] of Object.entries(native[kind])) {
    add(key, get(name));
  }
  if (kind === 'connector') {
    const label = get('labelStyle') as Record<string, unknown> | undefined;
    labelStyle.forEach(key => add(key, label?.[key]));
  }
  return style;
}

const nativeColor = (value: unknown) =>
  typeof value === 'object' && value ? { ...value } : value;

/** The native fields for what differs from the current style. */
export function writeStyle(
  kind: Styled,
  style: Style,
  current: Style = {},
  label?: object
) {
  const props: Record<string, unknown> = {};
  const texts: Record<string, unknown> = {};
  const names: Partial<Record<string, string>> = native[kind];
  for (const [key, value] of Object.entries(style)) {
    if (
      value === undefined ||
      same(publicStyle(value, key), current[key as keyof Style])
    ) {
      continue;
    }
    const name = names[key];
    if (name) {
      props[name] = nativeColor(value);
    } else {
      texts[key] = nativeColor(value);
    }
  }
  if (Object.keys(texts).length) {
    props.labelStyle = { ...label, ...texts };
  }
  return props;
}

export const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

const publicEnd = (value: unknown): Vertex | undefined => {
  const { id, position } = (value ?? {}) as { id?: string; position?: Point };
  const pair = Array.isArray(position)
    ? ([position[0], position[1]] as Point)
    : undefined;
  if (id) {
    // Older notes can hold a position that is slightly off the element.
    return pair?.every(part => part >= 0 && part <= 1)
      ? { id, position: pair }
      : { id };
  }
  return pair?.every(Number.isFinite) ? { at: pair } : undefined;
};

export function parseBounds(value: unknown): Bounds | undefined {
  try {
    const list: unknown = JSON.parse(String(value));
    return Array.isArray(list) &&
      list.length === 4 &&
      list.every(Number.isFinite) &&
      list[2] > 0 &&
      list[3] > 0
      ? (list as Bounds)
      : undefined;
  } catch {
    // Malformed geometry must not hide the rest of the canvas.
    return undefined;
  }
}

const shapes = new Set(['rect', 'ellipse', 'diamond', 'triangle']);

/** Reads elements as plain values. Native models never leave the host. */
export function canvasReader(
  source: CanvasSource,
  layout: CanvasFrames,
  custom: CustomElements,
  mayReadFiles: () => boolean = () => false
) {
  const { doc: store } = source;
  const blocks = store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  const surface = source.surface as SurfaceBlockModel;
  const elements = () => surface.elements.getValue();
  const primitive = (id: string) =>
    elements()?.has(id) ? surface.getElementById(id) : null;

  function fileOf(id: string) {
    if (!mayReadFiles()) return;
    const block = blocks.get(id);
    const get = (key: string) => block?.get('prop:' + key);
    const info = attachmentInfo.safeParse({
      sourceId: get('sourceId'),
      name: get('name'),
      ...(get('caption') != null && { caption: get('caption') }),
      size: get('size'),
      mime: get('type'),
    });
    return info.success ? info.data : undefined;
  }

  function kindOf(id: string): Kind | undefined {
    const data = elements()?.get(id);
    if (data) {
      const type = String(data.get('type'));
      switch (type) {
        case 'shape':
          return shapes.has(String(data.get('shapeType')))
            ? 'shape'
            : 'unsupported';
        case 'text':
        case 'connector':
        case 'group':
        case 'brush':
        case 'highlighter':
        case 'mindmap':
          return type;
        default:
          return 'unsupported';
      }
    }
    const flavour = blocks.get(id)?.get('sys:flavour');
    if (!flavour || !layout.onCanvas(id)) {
      return undefined;
    }
    if (flavour === 'affine:edgeless-text') return 'edgeless-text';
    if (flavour === 'affine:attachment')
      return fileOf(id) ? 'attachment' : 'unsupported';
    if (embedFlavour.safeParse(flavour).success) return 'embed';
    return flavour === 'affine:frame'
      ? 'frame'
      : flavour === 'affine:note'
        ? custom.read(id)
          ? 'custom'
          : 'note'
        : 'unsupported';
  }

  function mapTree(children: unknown): MapNode | undefined {
    if (!(children instanceof Y.Map)) {
      return undefined;
    }
    type Detail = { index?: string; parent?: string };
    const inside = new Map<string | undefined, string[]>();
    const details = new Map<string, Detail>();
    children.forEach((value: Detail, id: string) => {
      if (primitive(id)) {
        details.set(id, value);
        inside.set(value.parent, [...(inside.get(value.parent) ?? []), id]);
      }
    });
    const seen = new Set<string>();
    const node = (id: string): MapNode => {
      seen.add(id);
      const order = (key: string) => details.get(key)?.index ?? '';
      const next = (inside.get(id) ?? [])
        .filter(key => !seen.has(key))
        .sort((a, b) => (order(a) < order(b) ? -1 : 1))
        .map(node);
      const text = elements()?.get(id)?.get('text');
      return {
        id,
        text: text?.toString() ?? '',
        ...(next.length ? { children: next } : {}),
      };
    };
    const root = inside.get(undefined)?.[0];
    return root === undefined ? undefined : node(root);
  }

  // A shape that is being dragged has its position only in its model.
  const live = (id: string, value: unknown) =>
    layout.fresh(id)
      ? value
      : ((source.getElementById(id) as { xywh?: string } | null)?.xywh ??
        value);
  const derived = (id: string): Bounds | undefined => {
    const { x, y, w, h } = layout.box(id);
    return w > 0 && h > 0 ? [x, y, w, h] : undefined;
  };

  function element(id: string): CanvasElement | undefined {
    const kind = kindOf(id);
    if (!kind) {
      return undefined;
    }
    const model = primitive(id) as Record<string, unknown> | null;
    const block = model ? undefined : blocks.get(id);
    const get = (key: string) =>
      model ? model[key] : block?.get('prop:' + key);
    const rotate = Number(get('rotate') ?? 0);
    const parent = layout.parent(id);
    const place = {
      ...(rotate ? { rotate } : {}),
      locked: layout.locked(id),
      ...(parent ? { parent } : {}),
    };
    const text = (key: string) => get(key)?.toString() ?? '';
    const bounds =
      kind === 'group' || kind === 'mindmap' || kind === 'connector'
        ? undefined
        : parseBounds(live(id, get('xywh')));
    switch (kind) {
      case 'shape':
        return (
          bounds && {
            kind,
            shape: get('shapeType') as 'rect',
            bounds,
            text: text('text'),
            filled: !!get('filled'),
            style: readStyle(kind, get),
            ...place,
          }
        );
      case 'text':
        return (
          bounds && {
            kind,
            bounds,
            text: text('text'),
            style: readStyle(kind, get),
            ...place,
          }
        );
      case 'brush':
      case 'highlighter': {
        const points = (get('points') as number[][] | undefined) ?? [];
        return (
          bounds && {
            kind,
            points: points.map(([x, y, pressure]) =>
              pressure === undefined
                ? [x + bounds[0], y + bounds[1]]
                : [x + bounds[0], y + bounds[1], pressure]
            ),
            bounds,
            style: readStyle(kind, get),
            ...place,
          }
        );
      }
      case 'frame':
        return (
          bounds && {
            kind,
            bounds,
            title: text('title'),
            children: layout.children(id),
            style: readStyle(kind, get),
            ...place,
          }
        );
      case 'note': {
        const children = block?.get('sys:children');
        return (
          bounds && {
            kind,
            bounds,
            children: children instanceof Y.Array ? children.toArray() : [],
            style: readStyle(kind, get),
            ...place,
          }
        );
      }
      case 'edgeless-text': {
        const children = block?.get('sys:children');
        return bounds && children instanceof Y.Array
          ? {
              kind,
              bounds,
              children: children.toArray(),
              wrap: get('hasMaxWidth') === true,
              style: readStyle(kind, get),
              ...place,
            }
          : undefined;
      }
      case 'attachment': {
        const info = fileOf(id);
        return bounds && info && { kind, bounds, ...place, ...info };
      }
      case 'embed':
        return (
          bounds && {
            kind,
            bounds,
            flavour: embedFlavour.parse(block?.get('sys:flavour')),
            ...place,
          }
        );
      case 'custom': {
        const found = custom.read(id);
        return bounds && found && { kind, bounds, ...found, ...place };
      }
      case 'connector': {
        const start = publicEnd(get('source'));
        const end = publicEnd(get('target'));
        const mode = modes[Number(get('mode'))];
        if (!start || !end || !mode) {
          return undefined;
        }
        const arrow = (key: string) =>
          arrows.find(name => name === String(get(key)).toLowerCase());
        const startArrow = arrow('frontEndpointStyle');
        const endArrow = arrow('rearEndpointStyle');
        return {
          kind,
          source: start,
          target: end,
          mode,
          label: text('text'),
          ...(startArrow && { startArrow }),
          ...(endArrow && { endArrow }),
          style: readStyle(kind, get),
          ...place,
        };
      }
      case 'group': {
        const bounds = derived(id);
        return {
          kind,
          title: text('title'),
          children: layout.members(id),
          ...(bounds && { bounds }),
          ...place,
        };
      }
      case 'mindmap': {
        const root = mapTree(get('children'));
        const bounds = derived(id);
        return (
          root &&
          bounds && {
            kind,
            bounds,
            root,
            layout: layouts[[0, 1, 2].indexOf(Number(get('layoutType')))],
            theme: Number(get('style')),
            ...place,
          }
        );
      }
      default: {
        const type = model
          ? String(model.type)
          : String(block?.get('sys:flavour'));
        return { kind, type, ...(bounds && { bounds }), ...place };
      }
    }
  }

  function list(kinds?: ReadonlySet<Kind>) {
    const ids = [
      ...surface.elementModels.map(({ id }) => id),
      ...layout.frames(),
      ...layout.blockIds().filter(id => !layout.isFrame(id)),
      ...layout.notes(),
    ];
    return ids.filter(id => {
      const kind = kindOf(id);
      return kind && (!kinds || kinds.has(kind)) && !!element(id);
    });
  }

  return { element, kindOf, list, primitive, elements };
}

export type CanvasReader = ReturnType<typeof canvasReader>;
