import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import type * as Y from 'yjs';

import { canvasContent, validBounds } from './canvas-content';
import { nextFrame } from './canvas-events';
import {
  clientSpace,
  mountOverlay,
  type OverlayOptions,
} from './canvas-overlay';
import {
  type PresentOptions,
  presentSchema,
  type RenderOptions,
  renderSchema,
} from './canvas-schema';
import { pluginTool, type ToolSpec } from './canvas-tool';
import type { Contributions } from './contributions';
import { parse, PluginError } from './errors';
import type { Json } from './json';
import { isField } from './keybindings';
import { invoke, Lifetime, Signal } from './lifetime';
import type { ReadonlyReason, WorkspaceBinding } from './workspace';

type Point = [number, number];
type Root = HTMLElement & { gfx: GfxController };
type Verify = (handle: object, doc: Y.Doc, writing: boolean) => void;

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

// Only report an unmodified primary tap with the selection tool. Never
// intercept the editor's pan, selection, resize, drag or text gestures. If the
// callback returns true, the app does not get the double click of these taps:
// it would open its own preview on top of what the plugin opens.
function taps(root: Root, callback: (id: string) => unknown, flavour?: string) {
  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true, passive: true };
  let down:
    | { x: number; y: number; pointer: number; id: string; time: number }
    | undefined;
  let takenAt = -Infinity;
  const reset = () => {
    down = undefined;
  };
  root.addEventListener(
    'dblclick',
    event => {
      if (event.timeStamp - takenAt < 1000) {
        event.stopPropagation();
      }
    },
    options
  );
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
        invoke(() => {
          takenAt = -Infinity;
          if (callback(press.id) === true) {
            takenAt = event.timeStamp;
          }
        }, 'Canvas action failed');
      }
    },
    options
  );
  return () => controller.abort();
}

function checkPoint(point: Point) {
  if (
    !Array.isArray(point) ||
    point.length !== 2 ||
    !point.every(Number.isFinite)
  ) {
    throw new PluginError('invalid', 'Invalid point');
  }
  return point;
}

const locks = new WeakMap<EditorHost, { count: number; initial: boolean }>();

function attach(
  editor: EditorHost,
  root: Root,
  active: () => boolean,
  readonly: () => boolean,
  binding: WorkspaceBinding,
  id: string,
  lifetime: Lifetime,
  scope: Lifetime,
  verify: Verify,
  check: (capability?: string) => void,
  contributions?: Contributions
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
  const write = (doc: object, transaction = true) => {
    guard();
    verify(doc, store.spaceDoc, transaction);
    if (readonly() || store.readonly) {
      throw new PluginError('read_only', 'Read-only canvas');
    }
  };
  const content = canvasContent({
    id,
    source: gfx,
    guard,
    write,
    editor: () => {
      const active = binding.editor?.(store.spaceDoc);
      if (!active || active.store !== store) {
        throw new PluginError('closed', 'Canvas editor changed');
      }
      return active;
    },
    check,
    watch: stop => scope.add(stop),
    lifetime,
    contributions,
  });
  const space = clientSpace(editor, gfx);
  const view = () => {
    guard();
    const { center, zoom, width, height } = gfx.viewport;
    return { center: [center.x, center.y] as Point, zoom, width, height };
  };
  return {
    ...content,
    docId: store.id,
    workspaceId: store.workspace.id,
    get active() {
      return current();
    },
    get readonly() {
      return !current() || readonly() || store.readonly;
    },
    /** Why the canvas cannot be changed, if so. */
    get readonlyReason(): ReadonlyReason | undefined {
      if (!current() || !(readonly() || store.readonly)) {
        return undefined;
      }
      return binding.workspace?.openOptions?.isSharedMode
        ? 'shared'
        : (binding.readOnlyReason ?? 'permission');
    },
    get suspended() {
      return editor.inert;
    },
    viewport: view,
    setViewport(
      center: Point,
      zoom: number,
      { animate = false }: { animate?: boolean } = {}
    ) {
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
      const now = view();
      const smooth =
        animate &&
        (now.zoom !== zoom || now.center.some((at, i) => at !== center[i])) &&
        !matchMedia('(prefers-reduced-motion: reduce)').matches;
      gfx.viewport.setViewport(zoom, [...center], smooth);
    },
    onViewportChange(
      fn: (value: ReturnType<typeof view>) => void,
      options?: { throttle?: 'frame' | 'none' }
    ) {
      guard();
      let cancel: (() => void) | undefined;
      const report = () => {
        cancel = undefined;
        if (current()) {
          invoke(() => fn(view()), 'Viewport listener failed');
        }
      };
      const sub = gfx.viewport.viewportUpdated.subscribe(() => {
        if (options?.throttle === 'frame') {
          cancel ??= nextFrame(report);
        } else {
          report();
        }
      });
      return scope.add(() => {
        cancel?.();
        sub.unsubscribe();
      });
    },
    toCanvas(client: Point): Point {
      guard();
      return space.toCanvas(checkPoint(client));
    },
    toClient(point: Point): Point {
      guard();
      return space.toClient(checkPoint(point));
    },
    /** Your own tool that the user has chosen here, if so. */
    get tool(): string | undefined {
      const key = current() ? binding.tools.active(gfx) : undefined;
      return key?.startsWith(`${id}/`) ? key.slice(id.length + 1) : undefined;
    },
    setTool(name: string) {
      guard();
      if (name === 'default') {
        binding.tools.use(gfx);
        return;
      }
      const key = `${id}/${name}`;
      const tool = binding.tools.get(key);
      if (!tool) {
        throw new PluginError('not_found', 'Unknown canvas tool');
      }
      if (!tool.readonly && (readonly() || store.readonly)) {
        throw new PluginError('read_only', 'Read-only canvas');
      }
      binding.tools.use(gfx, key);
      // Escape leaves the tool, also before the first click on the canvas.
      if (!isField(document.activeElement)) {
        editor.std.event.active = true;
      }
    },
    /** A picture of the canvas, or of a part. */
    async render(options: RenderOptions = {}) {
      guard();
      const parsed = parse(renderSchema, options);
      const { renderCanvas } = await import('./canvas-render');
      const { query, elements } = content;
      return renderCanvas({ editor, gfx, guard, query, elements }, parsed);
    },
    /** Show frames one after the other, in full screen where possible. */
    async present(options: PresentOptions = {}) {
      guard();
      const parsed = parse(presentSchema, options);
      const { present } = await import('./canvas-present');
      guard();
      const frames = () => content.elements('frame');
      const isStopped = () => lifetime.disposed;
      return present({ editor, gfx, guard, scope, isStopped, frames }, parsed);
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
    onActivate(fn: (id: string) => unknown, flavour?: string) {
      guard();
      return scope.add(
        taps(
          root,
          id => {
            if (current()) {
              return fn(id);
            }
            return undefined;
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
    mount(element: HTMLElement, options?: OverlayOptions) {
      guard();
      return scope.add(mountOverlay(editor, gfx, element, options));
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
  };
}

type Handle = ReturnType<typeof attach>;
const editors = new WeakMap<Handle, GfxController>();

export function canvasAPI(
  binding: WorkspaceBinding,
  id: string,
  lifetime: Lifetime,
  verify: Verify,
  check: (capability?: string) => void,
  contributions?: Contributions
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
      id,
      lifetime,
      scope,
      verify,
      check,
      contributions
    );
    editors.set(handle, root.gfx);
    cached = { scope, handle };
    return handle;
  };
  let previous: Handle | undefined;
  let readonly = false;
  let reason: ReadonlyReason | undefined;
  const refresh = () => {
    const next = current();
    if (
      previous !== next ||
      readonly !== !!next?.readonly ||
      reason !== next?.readonlyReason
    ) {
      previous = next;
      readonly = !!next?.readonly;
      reason = next?.readonlyReason;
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
    /** Put a tool of your own into the toolbar of every canvas. */
    registerTool(spec: ToolSpec<Handle>) {
      check();
      const canvasOf = (gfx: GfxController) => {
        const canvas = current();
        return canvas && editors.get(canvas) === gfx ? canvas : undefined;
      };
      return lifetime.add(
        binding.tools.add(pluginTool(id, spec, canvasOf, lifetime)),
        'canvas.tool'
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
