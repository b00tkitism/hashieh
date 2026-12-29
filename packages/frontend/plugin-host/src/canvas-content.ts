import type { Store } from '@blocksuite/affine/store';
import type * as Y from 'yjs';

import type { ActiveEditor } from './block-access';
import { canvasElements } from './canvas-elements';
import { type ElementsChange, watchElements } from './canvas-events';
import { type CanvasSource, storeCanvas } from './canvas-model';
import { type Bounds } from './canvas-schema';
import type { Contributions } from './contributions';
import { PluginError, stored } from './errors';
import type { Json } from './json';
import { invoke, type Lifetime } from './lifetime';
import { readBlob } from './platform-call';
import { wholeWrites } from './transactions';

export type Image = {
  caption: string;
  sourceId: string;
  size: number;
  bounds: Bounds;
};

export function validBounds(bounds: unknown): bounds is Bounds {
  return (
    Array.isArray(bounds) &&
    bounds.length === 4 &&
    bounds.every(Number.isFinite) &&
    bounds[2] > 0 &&
    bounds[3] > 0
  );
}

export function imageSnapshot(block?: Y.Map<unknown>) {
  if (block?.get('sys:flavour') !== 'affine:image') {
    return;
  }
  const sourceId = block.get('prop:sourceId');
  const caption = block.get('prop:caption') ?? '';
  const xywh = block.get('prop:xywh');
  if (
    typeof sourceId !== 'string' ||
    typeof caption !== 'string' ||
    typeof xywh !== 'string'
  ) {
    return;
  }
  try {
    const bounds: Json = JSON.parse(xywh);
    if (validBounds(bounds)) {
      return { sourceId, caption, bounds };
    }
  } catch {
    // A malformed or incomplete preview must not hide the rest of the canvas.
  }
  return undefined;
}

function properties({ caption, sourceId, size, bounds }: Image) {
  if (
    typeof caption !== 'string' ||
    typeof sourceId !== 'string' ||
    !sourceId ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !validBounds(bounds)
  ) {
    throw new PluginError('invalid', 'Invalid image properties');
  }
  return {
    caption,
    sourceId,
    size,
    xywh: JSON.stringify(bounds),
    width: bounds[2],
    height: bounds[3],
  };
}

export type ContentOptions = {
  /** The plugin. */
  id: string;
  source: CanvasSource;
  /** The source at any later time, if that can be another one. */
  current?: () => CanvasSource | undefined;
  guard: () => void;
  write: (doc: object, transaction?: boolean) => void;
  editor: () => Pick<ActiveEditor, 'Text' | 'canvas'>;
  check: (capability?: string) => void;
  watch: (stop: () => void) => { dispose(): void };
  /** Calls back when another editor may show the note. */
  onDidChangeEditor?: (fn: () => void) => () => void;
  lifetime: Lifetime;
  /** The blocks that the plugin registered. */
  contributions?: Contributions;
};

/**
 * What a canvas holds, apart from how it is shown. A mounted canvas and
 * `doc.canvas` offer the same.
 */
export function canvasContent({
  id: plugin,
  source,
  current = () => source,
  guard,
  write,
  editor,
  check,
  watch,
  onDidChangeEditor,
  lifetime,
  contributions,
}: ContentOptions) {
  const store: Store = source.doc;
  // Those that check, or that rely on a check, are for the host.
  const {
    images,
    checkUpdate: _update,
    checkChildren: _children,
    doomedBy: _doomed,
    removeDoomed: _remove,
    ...elements
  } = canvasElements(source, guard, write, editor, contributions, () => {
    try {
      check('notes.read');
      return true;
    } catch {
      // Geometry remains usable when file metadata is unavailable.
      return false;
    }
  });
  return wholeWrites(store.spaceDoc, {
    ...elements,
    onDidChangeElements(fn: (event: ElementsChange) => void) {
      guard();
      const kind = 'event:canvas.elements';
      const notify = lifetime.timed(kind, fn);
      return watch(
        watchElements(
          store.spaceDoc,
          current,
          plugin,
          event => {
            invoke(() => notify(event), 'Canvas element listener failed');
          },
          onDidChangeEditor
        )
      );
    },
    async storeImage(doc: object, blob: Blob) {
      check('storage');
      write(doc, false);
      if (!blob?.type?.startsWith('image/')) {
        throw new PluginError('invalid', 'Expected an image');
      }
      const image = new Blob([await readBlob(blob)], { type: blob.type });
      write(doc, false);
      const key = await stored(store.blobSync.set(image));
      write(doc, false);
      return key;
    },
    insertImage(doc: object, image: Image) {
      write(doc);
      return images.insert(properties(image));
    },
    updateImage(doc: object, id: string, image: Image) {
      write(doc);
      images.check(id);
      images.update(id, properties(image));
    },
    replaceImageSource(doc: object, id: string, sourceId: string) {
      write(doc);
      images.check(id);
      if (typeof sourceId !== 'string' || !sourceId) {
        throw new PluginError('invalid', 'Invalid image source');
      }
      images.update(id, { sourceId });
    },
    removeImage(
      doc: object,
      id: string,
      options?: { connectors?: 'reject' | 'remove' }
    ) {
      write(doc);
      images.check(id);
      elements.removeElements(doc, [id], options);
    },
  });
}
export type CanvasContent = ReturnType<typeof canvasContent>;

type DocumentOptions = Omit<ContentOptions, 'source' | 'editor'> & {
  /** What changes the note now: an editor in any mode, or none. */
  editor: () => Pick<ActiveEditor, 'store' | 'Text' | 'gfx'> | undefined;
  tools: () => ActiveEditor['canvas'] | undefined;
};

/** The same operations for a note that need not be on screen. */
export function documentCanvas({
  editor,
  tools,
  ...options
}: DocumentOptions): CanvasContent {
  let last:
    | {
        store: Store;
        gfx?: CanvasSource;
        source: CanvasSource;
        content: CanvasContent;
      }
    | undefined;
  const parts = () => {
    options.guard();
    const active = editor();
    const canvas = tools();
    if (!active || !canvas) {
      throw new PluginError(
        'unavailable',
        'The canvas of this document is not available yet'
      );
    }
    return { ...active, canvas };
  };
  // The store of a note without an editor can be replaced at any time. Editors
  // of one note can share a store, but each has its own index and layers.
  const resolve = () => {
    const { store, gfx } = parts();
    if (last?.store !== store || last.gfx !== gfx) {
      const source = gfx ?? storeCanvas(store);
      const current = () => {
        try {
          return resolve().source;
        } catch {
          return undefined;
        }
      };
      last = {
        store,
        gfx,
        source,
        content: canvasContent({ ...options, source, current, editor: parts }),
      };
    }
    return last;
  };
  type Method = (...args: never[]) => unknown;
  const forward = <K extends keyof CanvasContent>(key: K) =>
    ((...args: never[]) =>
      (resolve().content[key] as Method)(...args)) as CanvasContent[K];
  return {
    element: forward('element'),
    elements: forward('elements'),
    query: forward('query'),
    bounds: forward('bounds'),
    blocks: forward('blocks'),
    contains: forward('contains'),
    locked: forward('locked'),
    onDidChangeElements: forward('onDidChangeElements'),
    insertElement: forward('insertElement'),
    updateElement: forward('updateElement'),
    removeElements: forward('removeElements'),
    removeElement: forward('removeElement'),
    arrange: forward('arrange'),
    orderFrames: forward('orderFrames'),
    storeImage: forward('storeImage'),
    insertImage: forward('insertImage'),
    updateImage: forward('updateImage'),
    replaceImageSource: forward('replaceImageSource'),
    removeImage: forward('removeImage'),
  };
}
