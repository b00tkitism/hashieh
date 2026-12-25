import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';

import { PluginError } from './errors';

const gestures = ['wheel', 'pinch', 'pan'] as const;
export type OverlayOptions = {
  space?: 'screen' | 'canvas';
  passthrough?: (typeof gestures)[number][];
};
type Position = { x: number; y: number };

/**
 * Convert between the window and the canvas. The editor measures its place only
 * when its size changes, not when something beside it does.
 */
export function clientSpace(editor: HTMLElement, { viewport }: GfxController) {
  return {
    toCanvas([clientX, clientY]: readonly [number, number]): [number, number] {
      const { left, top } = editor.getBoundingClientRect();
      const [x, y] = viewport.toModelCoord(clientX - left, clientY - top);
      return [x, y];
    },
    toClient(point: readonly [number, number]): [number, number] {
      const { left, top } = editor.getBoundingClientRect();
      const [x, y] = viewport.toViewCoord(...point);
      return [x + left, y + top];
    },
  };
}

// An editor only listens while the mouse or the focus is in it, and both can be
// on the overlay. The keys then stay where they were.
function whileActive(editor: EditorHost, run: () => void) {
  const { event: events } = editor.std;
  const wasActive = events.active;
  events.active = true;
  run();
  if (!wasActive) {
    events.active = false;
    const other = document.activeElement?.closest<EditorHost>('editor-host');
    if (other && other !== editor) {
      other.std.event.active = true;
    }
  }
}

// An overlay lies beside the editor, so the editor sees nothing of what happens
// on it. Hand over the gestures that move the view, and end what the overlay
// was doing with the same fingers.
function passGestures(
  editor: EditorHost,
  gfx: GfxController,
  element: HTMLElement,
  passed: ReadonlySet<string>
) {
  const controller = new AbortController();
  const options = {
    capture: true,
    passive: false,
    signal: controller.signal,
  };
  const { viewport } = gfx;
  const { toCanvas } = clientSpace(editor, gfx);
  const root = editor.querySelector('affine-edgeless-root') ?? editor;
  element.addEventListener(
    'wheel',
    event => {
      const zooms = event.ctrlKey || event.metaKey;
      if (event.defaultPrevented || !passed.has(zooms ? 'pinch' : 'wheel')) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      whileActive(editor, () =>
        root.dispatchEvent(new WheelEvent('wheel', event))
      );
    },
    { ...options, capture: false }
  );

  const fingers = new Map<number, Position & { target: EventTarget | null }>();
  let gesture: 'fingers' | 'middle' | undefined;
  const own = new WeakSet<Event>();
  const center = (points: Position[]) => ({
    x: points.reduce((sum, { x }) => sum + x, 0) / points.length,
    y: points.reduce((sum, { y }) => sum + y, 0) / points.length,
  });
  const spread = ([a, b]: Position[]) => Math.hypot(a.x - b.x, a.y - b.y);
  const stop = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  element.addEventListener(
    'pointerdown',
    event => {
      const isMiddle = event.pointerType === 'mouse' && event.button === 1;
      if (event.pointerType !== 'touch' && !(isMiddle && passed.has('pan'))) {
        return;
      }
      const { clientX: x, clientY: y, target } = event;
      fingers.set(event.pointerId, { x, y, target });
      if (isMiddle) {
        gesture = 'middle';
        stop(event);
      } else if (
        fingers.size === 2 &&
        (passed.has('pinch') || passed.has('pan'))
      ) {
        gesture = 'fingers';
        stop(event);
        for (const [pointerId, finger] of fingers) {
          const cancel = new PointerEvent('pointercancel', {
            pointerId,
            pointerType: 'touch',
            bubbles: true,
            clientX: finger.x,
            clientY: finger.y,
          });
          if (pointerId !== event.pointerId) {
            own.add(cancel);
            finger.target?.dispatchEvent(cancel);
          }
        }
      }
    },
    options
  );
  // Fingers can leave the element.
  document.addEventListener(
    'pointermove',
    event => {
      const finger = fingers.get(event.pointerId);
      if (!finger) {
        return;
      }
      const before = [...fingers.values()]
        .slice(0, 2)
        .map(item => ({ ...item }));
      finger.x = event.clientX;
      finger.y = event.clientY;
      if (!gesture) {
        return;
      }
      stop(event);
      const after = [...fingers.values()].slice(0, 2);
      if (viewport.locked) {
        return;
      }
      const [from, to] = [center(before), center(after)];
      // What is between the fingers stays there.
      const pans = passed.has('pan');
      const [x, y] = toCanvas(pans ? [from.x, from.y] : [to.x, to.y]);
      if (gesture === 'fingers' && after.length === 2 && passed.has('pinch')) {
        const scale = spread(after) / (spread(before) || 1);
        viewport.setZoom(viewport.zoom * scale, { x, y }, false, true, true);
      }
      if (pans) {
        const [nextX, nextY] = toCanvas([to.x, to.y]);
        viewport.applyDeltaCenter(x - nextX, y - nextY);
      }
    },
    options
  );
  const end = (event: PointerEvent) => {
    if (own.has(event) || !fingers.delete(event.pointerId)) {
      return;
    }
    if (gesture) {
      stop(event);
      // The finger that stays does not start to draw.
      if (!fingers.size) {
        gesture = undefined;
      }
    }
  };
  document.addEventListener('pointerup', end, options);
  document.addEventListener('pointercancel', end, options);
  return () => controller.abort();
}

// Keep a layer aligned with the canvas, so that its content can be placed with
// canvas coordinates.
function followCanvas(
  editor: EditorHost,
  parent: Element,
  gfx: GfxController,
  layer: HTMLElement
) {
  const { viewport } = gfx;
  const { toClient } = clientSpace(editor, gfx);
  const update = () => {
    const { left, top } = parent.getBoundingClientRect();
    const { zoom, viewScale } = viewport;
    const origin = toClient([0, 0]);
    const x = (origin[0] - left) / viewScale;
    const y = (origin[1] - top) / viewScale;
    layer.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
  };
  update();
  const subs = [
    viewport.viewportUpdated.subscribe(update),
    viewport.sizeUpdated.subscribe(update),
  ];
  return () => subs.forEach(sub => sub.unsubscribe());
}

export function mountOverlay(
  editor: EditorHost,
  gfx: GfxController,
  element: HTMLElement,
  { space = 'screen', passthrough = [] }: OverlayOptions = {}
) {
  if (
    !['screen', 'canvas'].includes(space) ||
    !Array.isArray(passthrough) ||
    passthrough.some(gesture => !gestures.includes(gesture))
  ) {
    throw new PluginError('invalid', 'Invalid overlay options');
  }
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
  const stops = [() => observer.disconnect()];
  let mounted = element;
  if (space === 'canvas') {
    mounted = document.createElement('div');
    Object.assign(mounted.style, {
      position: 'absolute',
      left: '0',
      top: '0',
      width: '0',
      height: '0',
      transformOrigin: '0 0',
    });
    mounted.append(element);
    stops.push(followCanvas(editor, viewport, gfx, mounted));
  }
  viewport.append(mounted);
  if (passthrough.length) {
    stops.push(passGestures(editor, gfx, element, new Set(passthrough)));
  }
  return () => {
    stops.forEach(stop => stop());
    element.remove();
    mounted.remove();
    element.style.removeProperty('--affine-canvas-inset-top');
  };
}
