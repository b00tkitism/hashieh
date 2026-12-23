import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import type * as Y from 'yjs';

import { canvasElements, reserveIndex } from './canvas-elements';
import { PluginError, stored } from './errors';
import type { Json } from './json';
import { invoke, Lifetime, Signal } from './lifetime';
import type { WorkspaceBinding } from './workspace';

type Bounds = [number, number, number, number];
type Image = {
  caption: string;
  sourceId: string;
  size: number;
  bounds: Bounds;
};
type Point = [number, number];
type Root = HTMLElement & { gfx: GfxController };
type Verify = (handle: object, doc: Y.Doc, writing: boolean) => void;

function validBounds(bounds: unknown): bounds is Bounds {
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

// Only report an unmodified primary tap with the selection tool. Never
// intercept the editor's pan, selection, resize, drag or text gestures.
function taps(root: Root, callback: (id: string) => void, flavour?: string) {
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true, passive: true };
  let down:
    | { x: number; y: number; pointer: number; id: string; time: number }
    | undefined;
  const reset = () => {
    down = undefined;
  };
  root.addEventListener(
    'pointerdown',
    event => {
      reset();
      const { gfx } = root;
      if (
        !event.isPrimary ||
        event.button ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !(event.target instanceof Element) ||
        event.target.closest(
          'button,input,textarea,[role=button],[contenteditable=true],.handle'
        ) ||
        gfx.tool.currentToolName$.peek() !== 'default' ||
        gfx.keyboard.spaceKey$.peek()
      ) {
        return;
      }
      const { clientX: x, clientY: y } = event;
      const point = gfx.viewport.toModelCoordFromClientCoord([x, y]);
      const hit = gfx.getElementByPoint(...point);
      if (
        hit &&
        !hit.isLocked() &&
        (!flavour || ('flavour' in hit && hit.flavour === flavour))
      ) {
        down = {
          x,
          y,
          pointer: event.pointerId,
          id: hit.id,
          time: event.timeStamp,
        };
      }
    },
    options
  );
  const move = (event: PointerEvent) => {
    if (
      down &&
      (event.pointerId !== down.pointer ||
        Math.hypot(event.clientX - down.x, event.clientY - down.y) > 5)
    ) {
      reset();
    }
  };
  document.addEventListener('pointermove', move, options);
  document.addEventListener('pointercancel', reset, options);
  document.addEventListener(
    'pointerup',
    event => {
      move(event);
      const press = down;
      reset();
      if (
        press &&
        event.timeStamp - press.time < 500 &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        invoke(() => callback(press.id), 'Canvas action failed');
      }
    },
    options
  );
  return () => controller.abort();
}

function overlay(editor: EditorHost, element: HTMLElement) {
  const viewport = editor.closest('.affine-edgeless-viewport');
  if (!viewport) {
    throw new PluginError('unavailable', 'Canvas viewport unavailable');
  }
  const header =
    document.querySelector('[data-testid="mobile-page-header"]') ??
    viewport.closest('.affine-page-viewport')?.parentElement
      ?.previousElementSibling;
  const update = () => {
    const overlap = header
      ? header.getBoundingClientRect().bottom -
        viewport.getBoundingClientRect().top
      : 0;
    element.style.setProperty(
      '--affine-canvas-inset-top',
      `${Math.max(0, overlap)}px`
    );
  };
  const observer = new ResizeObserver(update);
  if (header) {
    observer.observe(header);
  }
  observer.observe(viewport);
  update();
  viewport.append(element);
  return () => {
    observer.disconnect();
    element.remove();
    element.style.removeProperty('--affine-canvas-inset-top');
  };
}

const locks = new WeakMap<EditorHost, { count: number; initial: boolean }>();

function attach(
  editor: EditorHost,
  root: Root,
  active: () => boolean,
  readonly: () => boolean,
  binding: WorkspaceBinding,
  scope: Lifetime,
  verify: Verify,
  check: (capability?: string) => void
) {
  const { gfx } = root;
  const { store } = editor;
  const surface = gfx.surface;
  if (!surface) {
    throw new PluginError('unavailable', 'Canvas surface unavailable');
  }
  const current = () =>
    !scope.disposed &&
    root.isConnected &&
    editor.isConnected &&
    root.gfx === gfx &&
    gfx.surface === surface &&
    editor.store === store &&
    gfx.doc === store &&
    active();
  const guard = () => {
    if (!current()) {
      throw new PluginError('closed', 'Canvas closed');
    }
  };
  const locked = (id: string) => {
    guard();
    const model = gfx.getElementById(id);
    return !model || !('isLocked' in model) || model.isLocked() !== false;
  };
  const write = (doc: object, id?: string, transaction = true) => {
    guard();
    verify(doc, store.spaceDoc, transaction);
    if (readonly() || store.readonly) {
      throw new PluginError('read_only', 'Read-only canvas');
    }
    if (
      id !== undefined &&
      (store.getParent(id)?.id !== surface.id ||
        store.getBlock(id)?.model.flavour !== 'affine:image' ||
        locked(id))
    ) {
      throw new PluginError(
        store.getBlock(id)?.model.flavour === 'affine:image' &&
          store.getParent(id)?.id === surface.id
          ? 'read_only'
          : 'not_found',
        'Image missing, locked or moved'
      );
    }
  };
  const view = () => {
    guard();
    const { center, zoom, width, height } = gfx.viewport;
    return { center: [center.x, center.y] as Point, zoom, width, height };
  };
  return {
    ...canvasElements(gfx, guard, write, locked, value => {
      const active = binding.editor?.(store.spaceDoc);
      if (!active || active.store !== store) {
        throw new PluginError('closed', 'Canvas editor changed');
      }
      return new active.Text(value);
    }),
    docId: store.id,
    workspaceId: store.workspace.id,
    get active() {
      return current();
    },
    get readonly() {
      return !current() || readonly() || store.readonly;
    },
    get suspended() {
      return editor.inert;
    },
    viewport: view,
    setViewport(center: Point, zoom: number) {
      guard();
      if (
        !Array.isArray(center) ||
        center.length !== 2 ||
        !center.every(Number.isFinite) ||
        !Number.isFinite(zoom) ||
        zoom <= 0
      ) {
        throw new PluginError('invalid', 'Invalid viewport');
      }
      gfx.viewport.setViewport(zoom, [...center]);
    },
    onViewportChange(fn: (value: ReturnType<typeof view>) => void) {
      guard();
      const sub = gfx.viewport.viewportUpdated.subscribe(() => {
        if (current()) {
          invoke(() => fn(view()), 'Viewport listener failed');
        }
      });
      return scope.add(() => sub.unsubscribe());
    },
    selection() {
      guard();
      return [...gfx.selection.selectedIds];
    },
    select(ids: string[]) {
      guard();
      if (ids.some(id => !gfx.getElementById(id))) {
        throw new PluginError('not_found', 'Unknown canvas element');
      }
      gfx.selection.set({ elements: [...new Set(ids)], editing: false });
    },
    onSelectionChange(fn: (ids: string[]) => void) {
      guard();
      const sub = gfx.selection.slots.updated.subscribe(() => {
        if (current()) {
          invoke(
            () => fn([...gfx.selection.selectedIds]),
            'Canvas selection listener failed'
          );
        }
      });
      return scope.add(() => sub.unsubscribe());
    },
    onActivate(fn: (id: string) => void, flavour?: string) {
      guard();
      return scope.add(
        taps(
          root,
          id => {
            if (current()) {
              return fn(id);
            }
          },
          flavour
        )
      );
    },
    outlineImages(captionPrefix: string) {
      guard();
      if (!captionPrefix) {
        throw new PluginError('invalid', 'Expected a nonempty caption prefix');
      }
      const style = document.createElement('style');
      const attribute = `data-outline-${crypto.randomUUID()}`;
      root.setAttribute(attribute, '');
      style.textContent = `[${attribute}] affine-edgeless-image img[alt^="${CSS.escape(captionPrefix)}"] {
        outline: 1px solid var(--affine-v2-layer-insideBorder-border, #8884);
        outline-offset: -1px;
      }`;
      document.head.append(style);
      return scope.add(() => {
        root.removeAttribute(attribute);
        style.remove();
      });
    },
    mount(element: HTMLElement) {
      guard();
      return scope.add(overlay(editor, element));
    },
    suspendInput() {
      guard();
      const lock = locks.get(editor) ?? { count: 0, initial: editor.inert };
      lock.count++;
      locks.set(editor, lock);
      editor.inert = true;
      return scope.add(() => {
        if (--lock.count === 0) {
          locks.delete(editor);
          editor.inert = lock.initial;
        }
      });
    },
    blocks(flavour?: string) {
      guard();
      return surface.children
        .filter(block => !flavour || block.flavour === flavour)
        .map(block => block.id);
    },
    contains(id: string) {
      guard();
      return (
        store.getParent(id)?.id === surface.id ||
        !!surface.elements.getValue()?.has(id)
      );
    },
    locked,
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
    async storeImage(doc: object, blob: Blob) {
      check('storage');
      write(doc, undefined, false);
      if (!blob?.type?.startsWith('image/')) {
        throw new PluginError('invalid', 'Expected an image');
      }
      // Drawings exported in an iframe have that frame's Blob prototype.
      // The Web API brand check accepts them and rejects lookalike objects.
      const image = Blob.prototype.slice.call(blob, 0, blob.size, blob.type);
      const key = await stored(store.blobSync.set(image));
      write(doc, undefined, false);
      return key;
    },
    insertImage(doc: object, image: Image) {
      write(doc);
      return store.addBlock(
        'affine:image',
        {
          ...properties(image),
          index: reserveIndex(gfx),
        },
        surface.id
      );
    },
    updateImage(doc: object, id: string, image: Image) {
      write(doc, id);
      store.updateBlock(id, properties(image));
    },
    replaceImageSource(doc: object, id: string, sourceId: string) {
      write(doc, id);
      if (typeof sourceId !== 'string' || !sourceId) {
        throw new PluginError('invalid', 'Invalid image source');
      }
      store.updateBlock(id, { sourceId });
    },
    removeImage(doc: object, id: string) {
      write(doc, id);
      store.deleteBlock(id);
    },
  };
}

type Handle = ReturnType<typeof attach>;

export function canvasAPI(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  verify: Verify,
  check: (capability?: string) => void
) {
  let cached: { handle: Handle; scope: Lifetime } | undefined;
  const changes = new Signal<Handle | undefined>();
  const current = (): Handle | undefined => {
    check();
    if (cached?.handle.active) {
      return cached.handle;
    }
    cached?.scope.dispose();
    cached = undefined;
    const view = binding.view?.();
    const editor = view?.host;
    const doc = binding.activeDocId;
    if (
      !editor?.isConnected ||
      view?.mode !== 'edgeless' ||
      !doc ||
      editor.store.id !== doc ||
      !binding.hasDocument(doc) ||
      binding.workspace?.docCollection.docs.get(doc)?.spaceDoc !==
        editor.store.spaceDoc
    ) {
      return;
    }
    const root = editor.querySelector<Root>('affine-edgeless-root');
    if (
      !root?.isConnected ||
      !root.gfx?.surface ||
      root.gfx.doc !== editor.store
    ) {
      return;
    }
    const session = binding.session;
    const active = () => {
      const now = binding.view?.();
      return (
        !session.aborted &&
        binding.activeDocId === doc &&
        binding.hasDocument(doc) &&
        now?.host === editor &&
        now.mode === 'edgeless' &&
        binding.workspace?.docCollection.docs.get(doc)?.spaceDoc ===
          editor.store.spaceDoc
      );
    };
    const scope = new Lifetime();
    const handle = attach(
      editor,
      root,
      active,
      () => binding.readOnly,
      binding,
      scope,
      verify,
      check
    );
    cached = { scope, handle };
    return handle;
  };
  let previous: Handle | undefined;
  let readonly = false;
  const refresh = () => {
    const next = current();
    if (previous !== next || readonly !== !!next?.readonly) {
      previous = next;
      readonly = !!next?.readonly;
      changes.emit(next);
    }
  };
  let observing = false;
  const observe = () => {
    if (!observing) {
      observing = true;
      lifetime.add(binding.activeChanged.subscribe(refresh), 'host:canvas');
      lifetime.add(binding.viewChanged.subscribe(refresh), 'host:canvas');
      lifetime.add(
        binding.changes.subscribe(({ docId, added, changed, removed }) => {
          if (
            docId === binding.activeDocId &&
            !added.length &&
            !changed.length &&
            !removed.length
          ) {
            refresh();
          }
        }),
        'host:canvas'
      );
      lifetime.add(() => cached?.scope.dispose(), 'host:canvas');
    }
  };
  return {
    current() {
      check();
      observe();
      return current();
    },
    onDidChange(fn: (canvas?: Handle) => void) {
      check();
      observe();
      refresh();
      return lifetime.add(
        changes.subscribe(lifetime.timed('event:canvas', fn)),
        'event:canvas'
      );
    },
    async open(options?: { signal?: AbortSignal }) {
      check();
      observe();
      const session = binding.session;
      const doc = binding.activeDocId;
      const view = binding.view?.();
      options?.signal?.throwIfAborted();
      if (!doc || !view || !binding.hasDocument(doc)) {
        throw new PluginError('unavailable', 'No active document');
      }
      const ws = binding.current;
      const bound = ws && binding.bindDocument(ws, doc, lifetime);
      if (!bound) {
        throw new PluginError('closed', 'Document changed');
      }
      const navigation = new AbortController();
      const signals = [navigation.signal, session, lifetime.signal];
      if (options?.signal) {
        signals.push(options.signal);
      }
      const signal = AbortSignal.any(signals);
      const off = binding.activeChanged.subscribe(() =>
        navigation.abort(new PluginError('closed', 'Document changed'))
      );
      try {
        if (view.mode !== 'edgeless') {
          view.switchMode();
        }
        return await new Promise<Handle>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            detach();
            signal.removeEventListener('abort', abort);
          };
          const abort = () => {
            cleanup();
            reject(signal.reason);
          };
          const ready = (deadline = false) => {
            try {
              signal.throwIfAborted();
              if (!bound.isOpen() || binding.view?.()?.mode !== 'edgeless') {
                throw new PluginError('closed', 'Document changed');
              }
              const handle = current();
              if (handle) {
                cleanup();
                refresh();
                resolve(handle);
              } else if (deadline) {
                throw new DOMException(
                  'The canvas did not finish opening. Try again.',
                  'TimeoutError'
                );
              }
            } catch (error) {
              cleanup();
              reject(error);
            }
          };
          // A large mobile note can take several seconds to change mode.
          // The timer may run before the first frame after the editor binds,
          // so check the actual view once more, keeping cancellation separate.
          const detach = binding.viewChanged.subscribe(() => ready());
          const timer = setTimeout(() => ready(true), 15_000);
          signal.addEventListener('abort', abort, { once: true });
          ready();
        });
      } finally {
        off();
      }
    },
  };
}
