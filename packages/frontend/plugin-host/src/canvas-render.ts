import {
  CanvasRenderer,
  type ElementRenderer,
  ElementRendererIdentifier,
  RoughCanvas,
} from '@blocksuite/affine/blocks/surface';
import type { ImageBlockModel } from '@blocksuite/affine/model';
import { ImageProxyService } from '@blocksuite/affine/shared/adapters';
import { CANVAS_EXPORT_IGNORE_TAGS } from '@blocksuite/affine/shared/consts';
import type { EditorHost } from '@blocksuite/affine/std';
import type {
  GfxController,
  GfxPrimitiveElementModel,
} from '@blocksuite/affine/std/gfx';

import { customElementOf } from './canvas-custom-view';
import type { Bounds, Query, RenderOptions } from './canvas-schema';
import { escapeXML, SVGRecorder } from './canvas-svg';
import { readProperties } from './contributions';
import { PluginError } from './errors';

type Item = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  childIds?: string[];
  elementBound: { x: number; y: number; w: number; h: number };
};
type Block = Item & { flavour: string; rotate?: number };
/** The parts of the plugin's canvas that this needs. */
type Scene = {
  editor: EditorHost;
  gfx: GfxController;
  guard: () => void;
  query(options: Query): { id: string }[];
  elements(): string[];
};

// Browsers draw nothing, without an error, on a canvas above their limit. That
// of iOS is by far the lowest.
const isTouchApple =
  /iP(?:hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const maxArea = isTouchApple ? 2 ** 24 : 2 ** 27;
const maxSide = 16_000;
/** Each needs a copy of its part of the page. */
const maxBlocks = 1000;
const maxElements = 20_000;
const margin = 16;

const isBlock = (model: object): model is Block => 'flavour' in model;

function createCanvas(w: number, h: number) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const context = canvas.getContext('2d');
  if (!context) {
    throw new PluginError('limit', 'The browser has no memory for the picture');
  }
  return { canvas, context };
}

// Notes can change their own height while others are drawn.
const placed = ({ id, flavour, x, y, w, h, rotate, elementBound }: Block) =>
  ({ id, flavour, x, y, w, h, rotate, elementBound }) satisfies Block;

async function encode(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob | null>(resolve =>
    canvas.toBlob(resolve, 'image/png')
  );
  // Memory of canvases stays in use for a long time otherwise.
  canvas.width = canvas.height = 0;
  if (!blob) {
    throw new PluginError('limit', 'The browser has no memory for the picture');
  }
  return blob;
}

const dataURL = async (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });

export async function renderCanvas(scene: Scene, options: RenderOptions) {
  const { editor, gfx } = scene;
  const { std } = editor;
  const { ids, format = 'png', scale = 1, signal } = options;
  const check = () => {
    signal?.throwIfAborted();
    scene.guard();
  };
  const renderer = (gfx.surfaceComponent as { renderer?: unknown } | null)
    ?.renderer;
  if (!(renderer instanceof CanvasRenderer)) {
    throw new PluginError(
      'unavailable',
      'The renderer of this canvas cannot make pictures'
    );
  }

  /** What lies in the area, from the back to the front. */
  function select(bounds: Bounds, selected = ids) {
    const chosen = selected && withContents(selected);
    const items = scene
      .query({ bounds })
      .filter(({ id }) => !chosen || chosen.has(id))
      .map(({ id }) => modelOf(id))
      .filter(item => !!item)
      .map(item => (isBlock(item) ? placed(item) : item))
      .reverse();
    const blocks = items.filter(isBlock).length;
    if (blocks > maxBlocks || items.length > maxElements) {
      throw new PluginError(
        'limit',
        `Too many elements for one picture: ${items.length}, ${blocks} of them blocks`
      );
    }
    return items;
  }
  const modelOf = (id: string) =>
    gfx.getElementById(id) as unknown as Item | null;
  /** Around elements as they are drawn, turned and with their labels. */
  function outer(ids: string[]): Bounds | undefined {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const id of ids) {
      const bound = modelOf(id)?.elementBound;
      if (bound) {
        left = Math.min(left, bound.x);
        top = Math.min(top, bound.y);
        right = Math.max(right, bound.x + bound.w);
        bottom = Math.max(bottom, bound.y + bound.h);
      }
    }
    return left < right || top < bottom
      ? [left, top, right - left, bottom - top]
      : undefined;
  }
  function withContents(ids: string[]) {
    const all = new Set<string>();
    const add = (id: string) => {
      if (!all.has(id)) {
        all.add(id);
        modelOf(id)?.childIds?.forEach(add);
      }
    };
    ids.forEach(add);
    return all;
  }
  const failed = ({ id }: Item, cause: unknown) => {
    if (cause instanceof PluginError || signal?.aborted) {
      throw cause;
    }
    throw new PluginError(
      'unavailable',
      `Element ${id} could not be drawn: ${cause instanceof Error ? cause.message : cause}`,
      { cause }
    );
  };

  async function image({ id }: Block) {
    const { sourceId } = (gfx.getElementById(id) as ImageBlockModel).props;
    const blob = sourceId && (await std.store.blobSync.get(sourceId));
    check();
    if (!blob) {
      throw new PluginError(
        'not_downloaded',
        `The picture of element ${id} is missing`
      );
    }
    const url = URL.createObjectURL(blob);
    try {
      return await loaded(url);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  /** The drawing that a plugin gives for its own element. */
  function drawing({ id, w, h }: Block) {
    const model = std.store.getModelById(id);
    const found = model && customElementOf(model);
    const draw = found?.spec.canvas.renderStatic;
    const block = found && std.store.getModelById(found.id);
    if (!draw || !block) {
      return undefined;
    }
    const props = block.props as Record<string, unknown>;
    const value = {
      flavour: found.flavour,
      props: readProperties(found.spec, key => props[key]),
      text: (std.store.getParent(block)?.text ?? '').toString(),
    };
    const svg = found.lifetime.timed('view', draw)(value, [w, h]);
    check();
    const page = new DOMParser().parseFromString(String(svg), 'image/svg+xml');
    const root = page.documentElement;
    if (root.localName !== 'svg' || page.querySelector('parsererror')) {
      throw new PluginError('invalid', 'renderStatic has to return an SVG');
    }
    root.setAttribute('width', String(w));
    root.setAttribute('height', String(h));
    const text = new XMLSerializer().serializeToString(page);
    // As a picture, it can neither run scripts nor load anything.
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
  }
  async function loaded(url: string) {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    return picture;
  }

  // Copy the block as it is on the page, without the zoom of the view.
  async function content({ id, w, h }: Block, scale: number) {
    const view = std.view.getBlock(id);
    if (!view) {
      throw new PluginError('unavailable', `Element ${id} is not on the page`);
    }
    // The editor takes some far blocks out of the page while the user zooms.
    const temporary = !view.isConnected;
    const measuring = temporary || view.classList.contains('block-idle');
    const parent = view.parentNode;
    const after = view.nextSibling;
    const surface = gfx.surfaceComponent;
    try {
      // A virtualized note can be idle or detached. Its native size observer
      // must not write new layout measurements for an off-screen picture.
      if (measuring) view.dataset.affineCanvasCapture = '';
      if (temporary) surface?.append(view);
      const { default: html2canvas } = await import('html2canvas');
      const around = new Set<Node>();
      for (let node: Node | null = view; node;) {
        around.add(node);
        node = node.parentNode ?? (node as ShadowRoot).host ?? null;
      }
      const proxy = std.getOptional(ImageProxyService)?.imageProxyURL;
      return await html2canvas(view, {
        backgroundColor: null,
        logging: false,
        scale,
        proxy,
        useCORS: !proxy,
        ignoreElements: element =>
          CANVAS_EXPORT_IGNORE_TAGS.includes(element.tagName) ||
          (!around.has(element) &&
            !view.contains(element) &&
            document.body.contains(element)),
        onclone: (_, copy) => {
          Object.assign(copy.style, {
            display: 'block',
            left: '0',
            top: '0',
            width: `${w}px`,
            height: `${h}px`,
            transform: 'none',
            visibility: 'visible',
            contain: 'none',
          });
          copy.classList.remove('block-idle');
          // Custom elements were copied with all their styles, so also as hidden
          // as the editor makes what is not on screen.
          for (const inner of copy.querySelectorAll<HTMLElement>(
            '[style*="visibility: hidden"]'
          )) {
            inner.style.removeProperty('visibility');
          }
        },
      });
    } finally {
      if (measuring) {
        try {
          if (temporary && surface && view.parentNode === surface) {
            if (parent)
              parent.insertBefore(
                view,
                after?.parentNode === parent ? after : null
              );
            else view.remove();
          }
        } finally {
          delete view.dataset.affineCanvasCapture;
        }
      }
    }
  }

  function element(
    model: Item,
    context: CanvasRenderingContext2D,
    matrix: DOMMatrix,
    [x, y, w, h]: Bounds
  ) {
    const native = model as unknown as GfxPrimitiveElementModel;
    const { type, hidden, opacity } = native;
    const draw = std.getOptional<ElementRenderer>(
      ElementRendererIdentifier(type)
    );
    if (!draw || hidden || native.display === false) {
      return;
    }
    context.save();
    context.globalAlpha = opacity;
    draw(
      native,
      context,
      matrix.translate(model.x - x, model.y - y),
      renderer as CanvasRenderer,
      new RoughCanvas(context.canvas),
      { x, y, w, h }
    );
    context.restore();
  }

  async function raster(area: Bounds, items: Item[], fill?: string) {
    const [x, y, w, h] = area;
    const [width, height] = [w * scale, h * scale].map(size =>
      Math.max(1, Math.round(size))
    );
    if (width > maxSide || height > maxSide || width * height > maxArea) {
      throw new PluginError(
        'limit',
        `The picture would have ${width} by ${height} pixels. Use a smaller scale or area`
      );
    }
    const { canvas, context } = createCanvas(width, height);
    if (fill) {
      context.fillStyle = fill;
      context.fillRect(0, 0, width, height);
    }
    const matrix = new DOMMatrix().scale(scale);
    try {
      for (const item of items) {
        try {
          if (isBlock(item)) {
            const own = drawing(item);
            const source = own
              ? await loaded(own)
              : item.flavour === 'affine:image'
                ? await image(item)
                : await content(item, scale);
            check();
            const center = [item.x - x + item.w / 2, item.y - y + item.h / 2];
            context.setTransform(
              matrix
                .translate(center[0], center[1])
                .rotate(item.rotate ?? 0)
                .translate(-item.w / 2, -item.h / 2)
            );
            context.drawImage(source, 0, 0, item.w, item.h);
            context.setTransform(1, 0, 0, 1, 0, 0);
          } else {
            element(item, context, matrix, area);
          }
        } catch (error) {
          failed(item, error);
        }
      }
      return await encode(canvas);
    } catch (error) {
      canvas.width = canvas.height = 0;
      throw error;
    }
  }

  async function vector(area: Bounds, items: Item[], fill?: string) {
    const [x, y, w, h] = area;
    const recorder = new SVGRecorder();
    for (const item of items) {
      try {
        if (isBlock(item)) {
          const own = outer([item.id]);
          const svg = drawing(item);
          if (svg) {
            recorder.image(svg, item.x - x, item.y - y, item.w, item.h);
          } else if (own) {
            const url = await dataURL(await raster(own, [item]));
            check();
            recorder.image(url, own[0] - x, own[1] - y, own[2], own[3]);
          }
          continue;
        }
        const native = item as Item & {
          commands?: string;
          labelXYWH?: Bounds;
          strokeWidth?: number;
        };
        recorder.outline = native.commands ?? '';
        if (native.labelXYWH) {
          // What the editor leaves free around the label, see its renderer.
          const [lx, ly, lw, lh] = native.labelXYWH;
          const edge = 15 * (native.strokeWidth ?? 2);
          const box = (x: number, y: number, w: number, h: number) =>
            `M${x} ${y}h${w}v${h}h${-w}z`;
          recorder.outline =
            box(-edge / 2, -edge / 2, item.w + edge, item.h + edge) +
            box(lx - item.x - 3.5, ly - item.y - 3.5, lw + 7, lh + 7);
        }
        element(
          item,
          recorder as unknown as CanvasRenderingContext2D,
          new DOMMatrix(),
          area
        );
      } catch (error) {
        failed(item, error);
      }
    }
    const back = fill
      ? `<rect width="100%" height="100%" fill="${escapeXML(fill)}"/>`
      : '';
    return new Blob(
      [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w * scale}" height="${h * scale}" viewBox="0 0 ${w} ${h}"><defs>${recorder.defs.join('')}</defs>${back}${recorder.parts.join('')}</svg>`,
      ],
      { type: 'image/svg+xml' }
    );
  }

  /** A theme variable has a value only on the page. */
  function color() {
    const { background } = options;
    const style = getComputedStyle(editor);
    const value = (name: string) => style.getPropertyValue(name).trim();
    if (background === undefined) {
      return value('--affine-background-primary-color') || '#ffffff';
    }
    const plain = background.startsWith('--') ? value(background) : background;
    return plain === 'transparent' ? undefined : plain;
  }
  function areaOf(ids: string[]): Bounds {
    const bounds = outer(ids);
    if (!bounds) {
      throw new PluginError('invalid', 'There is nothing to draw');
    }
    const [x, y, w, h] = bounds;
    const left = Math.floor(x - margin);
    const top = Math.floor(y - margin);
    return [
      left,
      top,
      Math.ceil(x + w + margin) - left,
      Math.ceil(y + h + margin) - top,
    ];
  }

  check();
  await document.fonts?.ready;
  check();
  for (const id of ids ?? []) {
    if (!modelOf(id)) {
      throw new PluginError('not_found', `Unknown canvas element ${id}`);
    }
  }
  const everything = () => ids ?? scene.elements();
  const fill = color();
  if (format !== 'pdf') {
    const area = options.bounds ?? areaOf(everything());
    const draw = format === 'svg' ? vector : raster;
    return draw(area, select(area), fill);
  }

  // The pages of a presentation, or one page.
  const frames = (ids ?? [])
    .map(modelOf)
    .filter(
      (item): item is Block =>
        !!item && isBlock(item) && item.flavour === 'affine:frame'
    );
  const pages: Bounds[] = options.bounds
    ? [options.bounds]
    : frames.length && frames.length === ids?.length
      ? frames.map(({ x, y, w, h }) => [x, y, w, h])
      : [areaOf(everything())];
  const { PDFDocument } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  for (const [index, area] of pages.entries()) {
    // Each slide belongs to its own frame even where two frames overlap.
    const slide =
      !options.bounds && frames.length === ids?.length && frames[index];
    const png = await raster(
      area,
      select(area, slide ? [slide.id] : ids),
      fill
    );
    const picture = await pdf.embedPng(await png.arrayBuffer());
    const size: [number, number] = [area[2], area[3]];
    pdf.addPage(size).drawImage(picture, {
      x: 0,
      y: 0,
      width: size[0],
      height: size[1],
    });
    check();
  }
  const bytes = await pdf.save();
  check();
  return new Blob([bytes as Uint8Array<ArrayBuffer>], {
    type: 'application/pdf',
  });
}
