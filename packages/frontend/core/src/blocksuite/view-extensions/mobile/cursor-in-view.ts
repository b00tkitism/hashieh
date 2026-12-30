import { DisposableGroup } from '@blocksuite/affine/global/disposable';
import { clamp } from '@blocksuite/affine/global/gfx';
import { VirtualKeyboardProvider } from '@blocksuite/affine/shared/services';
import { LifeCycleWatcher } from '@blocksuite/affine/std';
import {
  GfxControllerIdentifier,
  type Viewport,
} from '@blocksuite/affine/std/gfx';
import { effect } from '@preact/signals-core';

/** The least space around the cursor. */
const GAP = 8;
/** The board and a text on it follow the keyboard and the letters after a moment. */
const SETTLE_TIME = 500;
/** Cap how long a single follow cycle can keep polling without new events. */
const MAX_FOLLOW_TIME = 3000;
/** Ignore subpixel layout jitter when checking whether the cursor settled. */
const MOVE_EPSILON = 0.5;
/** How long the text on the board can take to be drawn where the board has moved. */
const DRAWING_FRAMES = 3;
/** A text that stays where it is does not lie on the board. */
const MOVES_IN_VAIN = 3;
/** Cap total pans per follow cycle even if cursor coordinates keep drifting. */
const MAX_TOTAL_MOVES = 12;

/** What lies over the lower end of a board. */
const TOOLS = 'edgeless-toolbar-widget, affine-edgeless-zoom-toolbar-widget';
/** Containers whose editable descendants move with the canvas viewport. */
const CANVAS_CONTAINERS =
  'gfx-viewport, .edgeless-mount-point, edgeless-text-editor';

const awaitsPostGestureRefresh = (viewport: Viewport) =>
  viewport.SKIP_REFRESH_DURING_GESTURE &&
  viewport.element?.dataset.skipGestureRefresh !== undefined;

/**
 * Moves a board so that the cursor of a text on it stays between the bar at the top
 * and the keyboard. A page scrolls, but a board has nothing that does this.
 */
export class CursorInView extends LifeCycleWatcher {
  static override key = 'cursor-in-view';

  private _disposables = new DisposableGroup();

  private _frame = 0;

  private _until = 0;

  private _deadline = 0;

  private _last: DOMRect | null = null;

  private _framesToWait = 0;

  private _movesInVain = 0;

  private _totalMoves = 0;

  private _deferred = false;

  private _moving = false;

  private readonly _follow = () => {
    const now = performance.now();
    this._until = now + SETTLE_TIME;
    this._deadline = now + MAX_FOLLOW_TIME;
    this._movesInVain = 0;
    this._totalMoves = 0;
    this._framesToWait = 0;
    this._frame ||= requestAnimationFrame(this._check);
  };

  /** Whoever moves the board now decides where it goes. */
  private readonly _stop = () => {
    cancelAnimationFrame(this._frame);
    this._frame = 0;
    this._framesToWait = 0;
    this._totalMoves = 0;
    this._deferred = false;
    this._last = null;
  };

  private readonly _check = () => {
    this._frame = 0;
    const now = performance.now();
    const cursor = this._getCursor();
    if (!cursor) {
      this._last = null;
      this._framesToWait = 0;
      if (now < this._until) {
        this._frame = requestAnimationFrame(this._check);
      }
      return;
    }
    // It is not at rest yet, and a slow phone needs longer.
    const moved =
      !this._last ||
      Math.abs(this._last.x - cursor.x) > MOVE_EPSILON ||
      Math.abs(this._last.y - cursor.y) > MOVE_EPSILON;
    if (moved) {
      this._last = cursor;
      if (this._totalMoves < MAX_TOTAL_MOVES) {
        this._until = Math.min(now + SETTLE_TIME, this._deadline);
      }
      this._movesInVain = 0;
    }
    if (this._framesToWait > 0) this._framesToWait--;
    else if (
      this._movesInVain < MOVES_IN_VAIN &&
      this._totalMoves < MAX_TOTAL_MOVES
    ) {
      this._moveTo(cursor);
    }
    if (this._framesToWait > 0 || performance.now() < this._until) {
      this._frame = requestAnimationFrame(this._check);
    }
  };

  private _getCursor() {
    const { host, store } = this.std;
    if (store.readonly) return;
    const edgeless = host.querySelector('affine-edgeless-root');
    if (!edgeless) return;
    const { activeElement } = document;
    const { focusNode, focusOffset } = document.getSelection() ?? {};
    if (
      !focusNode ||
      !(activeElement instanceof HTMLElement) ||
      !activeElement.isContentEditable ||
      !activeElement.contains(focusNode) ||
      !edgeless.contains(focusNode)
    ) {
      return;
    }
    const element =
      focusNode instanceof Element ? focusNode : focusNode.parentElement;
    const canvasRoot = element?.closest(CANVAS_CONTAINERS);
    if (!canvasRoot || !edgeless.contains(canvasRoot)) return;
    const range = document.createRange();
    range.setStart(focusNode, focusOffset ?? 0);
    const rect = Array.from(range.getClientRects()).at(-1);
    if (rect && (rect.height > 0 || rect.width > 0)) return rect;
    // An empty line may have no place for the cursor itself.
    const vLine = element?.closest('v-line');
    if (!vLine) return;
    const vText =
      element?.closest('[data-v-text]') ?? vLine.querySelector('[data-v-text]');
    if (vText) {
      const textRect = vText.getBoundingClientRect();
      if (textRect.height > 0 || textRect.width > 0) return textRect;
      if (vText.firstChild) {
        const textRange = document.createRange();
        textRange.selectNodeContents(vText);
        const textRangeRect = Array.from(textRange.getClientRects()).at(-1);
        if (
          textRangeRect &&
          (textRangeRect.height > 0 || textRangeRect.width > 0)
        ) {
          return textRangeRect;
        }
      }
    }
    const lineRect = vLine.getBoundingClientRect();
    if (lineRect.height <= 0 && lineRect.width <= 0) return;
    const { direction, textAlign } = getComputedStyle(vLine);
    const isRtl = direction === 'rtl';
    let x: number;
    if (textAlign === 'center' || textAlign === '-webkit-center') {
      x = (lineRect.left + lineRect.right) / 2;
    } else if (
      textAlign === 'right' ||
      textAlign === '-webkit-right' ||
      (textAlign === 'end' && !isRtl) ||
      (isRtl &&
        textAlign !== 'left' &&
        textAlign !== '-webkit-left' &&
        textAlign !== 'end')
    ) {
      x = lineRect.right;
    } else {
      x = lineRect.left;
    }
    return new DOMRect(x, lineRect.top, 0, lineRect.height);
  }

  private _moveTo(cursor: DOMRect) {
    const viewport = this.std.getOptional(GfxControllerIdentifier)?.viewport;
    if (!viewport || viewport.locked) return;
    if (viewport.panning$.value || viewport.zooming$.value) {
      this._deferred = true;
      return;
    }
    if (this._deferred && awaitsPostGestureRefresh(viewport)) return;
    const scale = viewport.zoom * viewport.viewScale;
    if (!scale) return;
    const distance = (start: number, end: number, min: number, max: number) => {
      const before = start - min - GAP;
      // The start counts if there is not enough space for both.
      return before < 0 ? before : clamp(end - max + GAP, 0, before);
    };
    const { left, right, top, bottom } = this._getSpace(cursor);
    const x = distance(cursor.left, cursor.right, left, right);
    const y = distance(cursor.top, cursor.bottom, top, bottom);
    if (Math.abs(x) < 1 && Math.abs(y) < 1) return;

    this._framesToWait = DRAWING_FRAMES;
    this._movesInVain++;
    this._totalMoves++;
    this._moving = true;
    try {
      viewport.setCenter(
        viewport.centerX + x / scale,
        viewport.centerY + y / scale,
        true,
        false
      );
    } finally {
      this._moving = false;
    }
  }

  private _getSpace(cursor: DOMRect) {
    const { visualViewport, innerHeight, innerWidth } = window;
    const seen = visualViewport ?? {
      offsetLeft: 0,
      offsetTop: 0,
      width: innerWidth,
      height: innerHeight,
      scale: 1,
    };
    const headerBottom =
      Array.from(
        document.querySelectorAll('[data-testid="mobile-page-header"]')
      )
        .map(header => header.getBoundingClientRect())
        .find(rect => rect.height > 0 && rect.bottom > 0)?.bottom ?? 0;
    const top = Math.max(seen.offsetTop, headerBottom);
    const keyboardHeight =
      this.std.getOptional(VirtualKeyboardProvider)?.height$.peek() ?? 0;
    const viewScale = seen.scale || 1;
    const keyboard =
      seen.offsetTop +
      Math.min(
        seen.height,
        Math.max(0, innerHeight - keyboardHeight) / viewScale
      );
    const tools = Array.from(this.std.host.querySelectorAll(TOOLS))
      .map(tool => tool.getBoundingClientRect())
      .filter(
        ({ left, right, height }) =>
          height > 0 && left < cursor.right + GAP && right > cursor.left - GAP
      )
      .map(tool => tool.top);
    const enough = top + 2 * (cursor.height + GAP);
    const bottom = Math.min(
      keyboard,
      // Rather below the tools than nowhere, as on a phone that lies on its side.
      ...tools.filter(tool => tool >= enough)
    );
    return {
      left: seen.offsetLeft,
      right: seen.offsetLeft + seen.width,
      top,
      bottom,
    };
  }

  override mounted() {
    this._disposables.dispose();
    const disposables = (this._disposables = new DisposableGroup());
    const keyboard = this.std.getOptional(VirtualKeyboardProvider);
    const viewport = this.std.getOptional(GfxControllerIdentifier)?.viewport;
    disposables.addFromEvent(document, 'selectionchange', this._follow);
    disposables.addFromEvent(window, 'resize', this._follow);
    disposables.addFromEvent(window, 'pointerdown', this._stop, true);
    disposables.addFromEvent(window, 'wheel', this._stop, {
      capture: true,
      passive: true,
    });
    if (window.visualViewport) {
      disposables.addFromEvent(window.visualViewport, 'resize', this._follow);
      disposables.addFromEvent(window.visualViewport, 'scroll', this._follow);
    }
    if (keyboard) {
      disposables.add(
        effect(() => {
          void [keyboard.visible$.value, keyboard.height$.value];
          this._follow();
        })
      );
    }
    if (viewport) {
      const onGestureEnd = () => {
        if (
          !this._deferred ||
          viewport.panning$.value ||
          viewport.zooming$.value
        ) {
          return;
        }
        if (awaitsPostGestureRefresh(viewport)) return;
        this._deferred = false;
        this._follow();
      };
      disposables.add(
        viewport.panning$.subscribe(panning => {
          if (!panning) onGestureEnd();
        })
      );
      disposables.add(
        viewport.zooming$.subscribe(zooming => {
          if (!zooming) onGestureEnd();
        })
      );
      disposables.add(
        viewport.viewportUpdated.subscribe(() => {
          if (
            this._moving ||
            !this._deferred ||
            viewport.panning$.value ||
            viewport.zooming$.value
          ) {
            return;
          }
          this._deferred = false;
          this._follow();
        })
      );
    }
    disposables.add(this._stop);
  }

  override unmounted() {
    this._disposables.dispose();
  }
}
