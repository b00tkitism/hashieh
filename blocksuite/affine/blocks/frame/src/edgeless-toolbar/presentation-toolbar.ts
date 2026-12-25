import {
  DefaultTool,
  EdgelessLegacySlotIdentifier,
} from '@blocksuite/affine-block-surface';
import { toast } from '@blocksuite/affine-components/toast';
import { PanTool } from '@blocksuite/affine-gfx-pointer';
import type { FrameBlockModel } from '@blocksuite/affine-model';
import {
  EditPropsStore,
  ViewportElementProvider,
} from '@blocksuite/affine-shared/services';
import { EdgelessToolbarToolMixin } from '@blocksuite/affine-widget-edgeless-toolbar';
import { Bound, clamp } from '@blocksuite/global/gfx';
import { SignalWatcher } from '@blocksuite/global/lit';
import {
  EndPointArrowIcon,
  ExpandCloseIcon,
  ExpandFullIcon,
  StartPointArrowIcon,
  StopAiIcon,
} from '@blocksuite/icons/lit';
import type { BlockComponent } from '@blocksuite/std';
import type { ToolOptions } from '@blocksuite/std/gfx';
import { effect } from '@preact/signals-core';
import { cssVar } from '@toeverything/theme';
import { css, html, LitElement, nothing, type PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';

import {
  EdgelessFrameManagerIdentifier,
  isFrameBlock,
  type NavigatorMode,
} from '../frame-manager';
import { PresentTool } from '../present-tool';

export class PresentationToolbar extends EdgelessToolbarToolMixin(
  SignalWatcher(LitElement)
) {
  static override styles = css`
    :host {
      align-items: inherit;
      width: 100%;
      height: 100%;
      gap: 8px;
      padding-right: 2px;
    }
    .full-divider {
      width: 8px;
      height: 100%;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .full-divider::after {
      content: '';
      width: 1px;
      height: 100%;
      background: var(--affine-border-color);
      transform: scaleX(0.5);
    }
    .config-buttons {
      display: flex;
      gap: 10px;
    }
    .edgeless-frame-navigator {
      width: 140px;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .edgeless-frame-navigator.dense {
      width: auto;
    }

    .edgeless-frame-navigator-title {
      display: inline-block;
      cursor: pointer;
      overflow: hidden;
      white-space: nowrap;
      text-align: -webkit-match-parent;
      text-align: match-parent;
      text-overflow: ellipsis;
      padding-right: 8px;
    }

    .edgeless-frame-navigator-count {
      color: var(--affine-text-secondary-color);
      white-space: nowrap;
    }
    .edgeless-frame-navigator-stop {
      border: none;
      cursor: pointer;
      padding: 4px;
      border-radius: 8px;
      position: relative;
      overflow: hidden;

      svg {
        display: block;
        width: 24px;
        height: 24px;
        color: white;
      }
    }
    .edgeless-frame-navigator-stop::before {
      content: '';
      position: absolute;
      top: 0;
      left: 0;
      width: 100%;
      height: 100%;
      background: transparent;
      border-radius: inherit;
    }
    .edgeless-frame-navigator-stop:hover::before {
      background: var(--affine-hover-color);
    }
  `;

  _cachedIndex = -1;

  private _timer?: ReturnType<typeof setTimeout>;

  override type = PresentTool;

  private get _cachedPresentHideToolbar() {
    return !!this.edgeless.std
      .get(EditPropsStore)
      .getStorage('presentHideToolbar');
  }

  private set _cachedPresentHideToolbar(value) {
    this.edgeless.std
      .get(EditPropsStore)
      .setStorage('presentHideToolbar', !!value);
  }

  private get _frames(): FrameBlockModel[] {
    return (
      this._state.source?.frames() ??
      this.edgeless.std.get(EdgelessFrameManagerIdentifier).frames
    );
  }

  /** The number of the frame, also while the hand tool moves the view. */
  get indexNow() {
    const { place } = this._state;
    return place
      ? findPlace(
          place,
          this._frames.map(({ id }) => id)
        )
      : this._currentFrameIndex;
  }

  /** Whether this editor, and not one beside it, fills the screen. */
  private get _isFullScreen() {
    const { fullscreenElement } = document;
    return !!fullscreenElement && isInside(this.edgeless, fullscreenElement);
  }

  /**
   * Call it for each change, as only the change tells whether the presentation
   * was left. Something on a frame, such as a video, can fill the screen for a
   * while, and the browser then leaves both at once.
   */
  private _followFullScreen() {
    const { fullscreenElement } = document;
    const { viewportElement } = this.edgeless.std.get(ViewportElementProvider);
    const state = this._state;
    const isFull = this._isFullScreen;
    const hadPart = state.hasPart;
    state.hasPart =
      !!fullscreenElement &&
      !isFull &&
      (isInside(fullscreenElement, viewportElement) ||
        isInside(fullscreenElement, this.edgeless));
    if (hadPart && !state.hasPart && this._isPresenting) {
      // It had the focus, and the editor does not get the keys back by itself.
      this.edgeless.std.event.active = true;
    }
    if (state.hasPart || isFull === state.isFull) {
      return;
    }
    // The size of the view follows a moment later.
    const { run } = state;
    setTimeout(() => {
      // Another presentation can have started since, or this one has ended.
      const isInUse = isFull
        ? this._isPresenting || (this._isFullScreen && !leaving)
        : this.edgeless.isConnected;
      if (state.run === run && isInUse) {
        state.toolbar?._moveToCurrentFrame(true);
      }
    }, 400);
    state.isFull = isFull;
    return isFull ? 'entered' : 'left';
  }

  get dense() {
    return this.containerWidth < 554;
  }

  get host() {
    return this.edgeless.host;
  }

  get slots() {
    return this.edgeless.std.get(EdgelessLegacySlotIdentifier);
  }

  constructor(edgeless: BlockComponent) {
    super();
    this.edgeless = edgeless;
  }

  private _bindHotKey() {
    const handleKeyIfFrameNavigator = (action: () => void) => () => {
      if (this.edgelessTool.toolType === PresentTool) {
        action();
      }
    };

    this.edgeless.bindHotKey(
      {
        ArrowLeft: handleKeyIfFrameNavigator(() => this._previousFrame()),
        ArrowRight: handleKeyIfFrameNavigator(() => this._nextFrame()),
        Escape: handleKeyIfFrameNavigator(() => this._exitPresentation()),
      },
      {
        global: true,
      }
    );
  }

  /** The presentation ends with it: set the tool to default or pan. */
  private _leaveTool() {
    endPresentation(this._state);
    if (this.edgeless.store.readonly) {
      this.setEdgelessTool(PanTool, { panning: false });
    } else {
      this.setEdgelessTool(DefaultTool);
    }
  }

  _exitPresentation() {
    if (this._timer && this.isConnected) {
      // The frame does not fit the full screen yet.
      this._showFirst();
      this._moveToCurrentFrame(true);
    }
    this._leaveTool();

    // Not the full screen of something else, also if ours was refused.
    if (
      document.fullscreenElement &&
      (this._isFullScreen || this._state.isFull)
    ) {
      leaveFullScreen();
    }

    // Reset the flag when fully exiting presentation mode
    this.edgeless.std
      .get(EditPropsStore)
      .setStorage('presentNoFrameToastShown', false);
  }

  private _moveToCurrentFrame(forceMove = false) {
    const currentToolOption = this.gfx.tool.currentToolOption$.value;
    const toolOptions = currentToolOption?.options;

    // If PresentTool is being activated after a temporary pan (indicated by restoredAfterPan)
    // and a forced move isn't explicitly requested, skip moving to the current frame.
    // This preserves the user's panned position instead of resetting to the frame's default view.
    if (
      currentToolOption?.toolType === PresentTool &&
      toolOptions?.restoredAfterPan &&
      !forceMove
    ) {
      // Clear the flag so future navigations behave normally
      // Here we modify the tool's activated option to avoid triggering setTool update
      const currentTool = this.gfx.tool.currentTool$.peek();
      if (currentTool?.activatedOption) {
        currentTool.activatedOption.restoredAfterPan = false;
      }
      return;
    }

    const current = this._currentFrameIndex;
    const viewport = this.gfx.viewport;
    const frame = this._frames[current];

    if (frame) {
      let bound = Bound.deserialize(frame.xywh);

      if (this._navigatorMode === 'fill') {
        const vb = viewport.viewportBounds;
        const center = bound.center;
        let w, h;
        if (vb.w / vb.h > bound.w / bound.h) {
          w = bound.w;
          h = (w * vb.h) / vb.w;
        } else {
          h = bound.h;
          w = (h * vb.w) / vb.h;
        }
        bound = Bound.fromCenter(center, w, h);
      }

      viewport.setViewportByBound(bound, [0, 0, 0, 0], false);
      this.slots.navigatorFrameChanged.next(
        this._frames[this._currentFrameIndex]
      );
    }
  }

  /** The frame to begin with is shown once the screen is full, or earlier. */
  private _showFirst() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = undefined;
      this._currentFrameIndex = this._cachedIndex;
    }
  }

  private _nextFrame() {
    this._showFirst();
    const frames = this._frames;
    const min = 0;
    const max = frames.length - 1;
    if (this._currentFrameIndex === frames.length - 1) {
      toast(this.host, 'You have reached the last frame');
    } else {
      this._currentFrameIndex = clamp(this._currentFrameIndex + 1, min, max);
      // Full screen can still be on its way.
      this._cachedIndex = this._currentFrameIndex;
    }
  }

  private _previousFrame() {
    this._showFirst();
    const frames = this._frames;
    const min = 0;
    const max = frames.length - 1;
    if (this._currentFrameIndex === 0) {
      toast(this.host, 'You have reached the first frame');
    } else {
      this._currentFrameIndex = clamp(this._currentFrameIndex - 1, min, max);
      // Full screen can still be on its way.
      this._cachedIndex = this._currentFrameIndex;
    }
  }

  /**
   * Toggle fullscreen, but keep edgeless tool to frameNavigator
   * If already fullscreen, exit fullscreen
   * If not fullscreen, enter fullscreen
   */
  private _toggleFullScreen() {
    if (document.fullscreenElement) {
      leaveFullScreen();
      this._fullScreenMode = false;
    } else {
      const { viewportElement } = this.edgeless.std.get(
        ViewportElementProvider
      );
      launchIntoFullscreen(viewportElement, () => {
        // The presentation can have ended before the browser was ready.
        if (!this._isPresenting && document.fullscreenElement) {
          leaveFullScreen();
        }
      });
      this._fullScreenMode = true;
    }
  }

  get _state() {
    let state = states.get(this.edgeless);
    if (!state) {
      const created: PresentationState = { hasEnded: true, run: 0 };
      states.set(this.edgeless, created);
      // The editor can close during a pause.
      this.edgeless.disposables.add(() => created.pause?.abort());
      return created;
    }
    return state;
  }

  /**
   * Whether frames are shown. While the hand tool moves the view, this toolbar
   * is not on the page, and only the end of a presentation tells them apart.
   */
  private get _isPresenting() {
    const toolType = this.gfx.tool.currentToolOption$.peek()?.toolType;
    return (
      this.edgeless.isConnected &&
      !this._state.hasEnded &&
      (toolType === PresentTool || toolType === PanTool)
    );
  }

  override connectedCallback(): void {
    super.connectedCallback();

    const { _disposables } = this;

    _disposables.add(
      effect(() => {
        const currentToolOption = this.gfx.tool.currentToolOption$.value;

        if (currentToolOption?.toolType === PresentTool) {
          const opts = currentToolOption.options as
            | ToolOptions<PresentTool>
            | undefined;

          const state = this._state;
          // The browser tells a moment later that full screen was left.
          const wasLeft = state.isFull && !document.fullscreenElement;
          if (opts?.restoredAfterPan && (state.hasEnded || wasLeft)) {
            // It was ended while the hand tool moved the view.
            this._exitPresentation();
            return;
          }
          // Not the one above, which never shows a frame.
          state.toolbar = this;
          if (state.place && !opts?.restoredAfterPan) {
            // The hand tool was chosen for good, and this is another one.
            endPresentation(state);
          }
          if (state.hasEnded) {
            state.hasEnded = false;
            state.source = undefined;
            state.place = undefined;
            state.isFull = this._isFullScreen;
            state.hasPart = false;
            state.run++;
          }
          const isAlreadyFullscreen = !!document.fullscreenElement;

          if (leaving) {
            // The last presentation ends only now. Do not end this one with it.
            this._fullScreenMode = false;
            leaving
              .then(() => {
                if (
                  this.isConnected &&
                  this._isPresenting &&
                  !document.fullscreenElement
                ) {
                  this._toggleFullScreen();
                }
              })
              .catch(console.error);
          } else if (!isAlreadyFullscreen) {
            this._toggleFullScreen();
          } else {
            this._fullScreenMode = true;
          }

          const { place } = state;
          if (place) {
            // The toolbar before the pause was another element.
            const ids = this._frames.map(({ id }) => id);
            const index = findPlace(place, ids);
            state.place = undefined;
            this._currentFrameIndex = index;
            if (place.isChosen || ids[index] !== place.ids[place.index]) {
              // Another frame than the one on the screen.
              queueMicrotask(() => {
                if (this.isConnected) {
                  this._moveToCurrentFrame(true);
                }
              });
            }
          }
          this._cachedIndex = this._currentFrameIndex;
          this._navigatorMode = opts?.mode ?? this._navigatorMode;

          const selection = this.gfx.selection;
          if (
            selection.selectedElements.length > 0 &&
            isFrameBlock(selection.selectedElements[0])
          ) {
            const selectedFrameId = selection.selectedElements[0].id;
            const indexOfSelectedFrame = this._frames.findIndex(
              frame => frame.id === selectedFrameId
            );
            if (indexOfSelectedFrame !== -1) {
              this._cachedIndex = indexOfSelectedFrame;
            }
          }

          const store = this.edgeless.std.get(EditPropsStore);
          if (this._frames.length === 0) {
            if (!store.getStorage('presentNoFrameToastShown')) {
              toast(
                this.host,
                'The presentation requires at least 1 frame. You can firstly create a frame.',
                5000
              );
              store.setStorage('presentNoFrameToastShown', true);
            }
          } else {
            // If frames exist, and the flag was set, reset it.
            // This allows the toast to show again if all frames are subsequently deleted.
            if (store.getStorage('presentNoFrameToastShown')) {
              store.setStorage('presentNoFrameToastShown', false);
            }
          }
        } else if (currentToolOption?.toolType !== PanTool) {
          endPresentation(this._state);
        }
        this.requestUpdate();
      })
    );
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    const state = this._state;
    if (!state.hasEnded && this.edgeless.isConnected) {
      state.place ??= {
        ids: this._frames.map(({ id }) => id),
        index: this._currentFrameIndex,
      };
      this._watchPause();
    }
  }

  /**
   * While the hand tool moves the view, there is no toolbar that could hear of
   * the end. The tool comes back all the same once the key is released.
   */
  private _watchPause() {
    const { currentToolOption$ } = this.gfx.tool;
    const state = this._state;
    const controller = new AbortController();
    state.pause?.abort();
    state.pause = controller;
    const stop = effect(() => {
      const toolType = currentToolOption$.value?.toolType;
      if (toolType !== PanTool) {
        if (toolType !== PresentTool) {
          endPresentation(state);
        }
        controller.abort();
      }
    });
    controller.signal.addEventListener('abort', stop);
    if (controller.signal.aborted) {
      stop();
      return;
    }
    document.addEventListener(
      'fullscreenchange',
      () => {
        if (this._followFullScreen() === 'left' && !leaving) {
          controller.abort();
          this._leaveTool();
        }
      },
      { signal: controller.signal }
    );
  }

  override firstUpdated() {
    const { _disposables } = this;

    this._bindHotKey();

    _disposables.add(
      this.slots.navigatorSettingUpdated.subscribe(({ fillScreen }) => {
        if (fillScreen !== undefined) {
          this._navigatorMode = fillScreen ? 'fill' : 'fit';
        }
      })
    );

    _disposables.addFromEvent(document, 'fullscreenchange', () => {
      const change = this._followFullScreen();
      if (!change) {
        this.slots.fullScreenToggled.next();
        return;
      }
      if (change === 'entered') {
        this._timer = setTimeout(() => this._showFirst(), 400);
      } else {
        clearTimeout(this._timer);
        this._timer = undefined;
        if (this._isPresenting && this._fullScreenMode) {
          this._leaveTool();
        }
      }

      this.slots.fullScreenToggled.next();
    });

    this._navigatorMode =
      this.edgeless.std.get(EditPropsStore).getStorage('presentFillScreen') ===
      true
        ? 'fill'
        : 'fit';
  }

  override render() {
    const current = this._currentFrameIndex;
    const frames = this._frames;
    const frame = frames[current];

    return html`
      <style>
        :host {
          display: flex;
        }
      </style>
      <edgeless-tool-icon-button
        .iconContainerPadding=${0}
        .tooltip=${'Previous'}
        .iconSize=${'24px'}
        @click=${() => this._previousFrame()}
      >
        ${StartPointArrowIcon()}
      </edgeless-tool-icon-button>

      <div class="edgeless-frame-navigator ${this.dense ? 'dense' : ''}">
        ${
          this.dense
            ? nothing
            : html`<span
                style="color: ${cssVar('textPrimaryColor')}"
                dir="auto"
                class="edgeless-frame-navigator-title"
                @click=${() => this._moveToCurrentFrame()}
              >
                ${frame?.props.title ?? 'no frame'}
              </span>`
        }

        <span class="edgeless-frame-navigator-count">
          ${frames.length === 0 ? 0 : current + 1} / ${frames.length}
        </span>
      </div>

      <edgeless-tool-icon-button
        .tooltip=${'Next'}
        @click=${() => this._nextFrame()}
        .iconContainerPadding=${0}
        .iconSize=${'24px'}
      >
        ${EndPointArrowIcon()}
      </edgeless-tool-icon-button>

      <div class="full-divider"></div>

      <div class="config-buttons">
        <edgeless-tool-icon-button
          .tooltip=${
            document.fullscreenElement
              ? 'Exit Full Screen'
              : 'Enter Full Screen'
          }
          @click=${() => this._toggleFullScreen()}
          .iconContainerPadding=${0}
          .iconContainerWidth=${'24px'}
          .iconSize=${'24px'}
        >
          ${document.fullscreenElement ? ExpandCloseIcon() : ExpandFullIcon()}
        </edgeless-tool-icon-button>

        ${
          this.dense
            ? nothing
            : html`<edgeless-frame-order-button
                .popperShow=${this.frameMenuShow}
                .setPopperShow=${this.setFrameMenuShow}
                .edgeless=${this.edgeless}
              >
              </edgeless-frame-order-button>`
        }

        <edgeless-navigator-setting-button
          .edgeless=${this.edgeless}
          .hideToolbar=${this._cachedPresentHideToolbar}
          .onHideToolbarChange=${(hideToolbar: boolean) => {
            this._cachedPresentHideToolbar = hideToolbar;
          }}
          .popperShow=${this.settingMenuShow}
          .setPopperShow=${this.setSettingMenuShow}
          .includeFrameOrder=${this.dense}
        >
        </edgeless-navigator-setting-button>
      </div>

      <div class="full-divider"></div>

      <button
        class="edgeless-frame-navigator-stop"
        @click=${this._exitPresentation}
        style="background: ${cssVar('warningColor')}"
      >
        ${StopAiIcon()}
      </button>
    `;
  }

  protected override updated(changedProperties: PropertyValues) {
    const currentToolOption = this.gfx.tool.currentToolOption$.value;
    const isPresentToolActive = currentToolOption?.toolType === PresentTool;
    const toolOptions = currentToolOption?.options;
    const isRestoredAfterPan = !!(
      isPresentToolActive && toolOptions?.restoredAfterPan
    );

    if (changedProperties.has('_currentFrameIndex') && isPresentToolActive) {
      // When the current frame index changes (e.g., user navigates), a viewport update is needed.
      // However, if PresentTool is merely being restored after a pan (isRestoredAfterPan = true)
      // without an explicit index change in this update cycle, we avoid forcing a move to preserve the panned position.
      // Thus, `forceMove` is true unless it's a pan restoration.
      const shouldForceMove = !isRestoredAfterPan;
      this._moveToCurrentFrame(shouldForceMove);
    } else if (isPresentToolActive && changedProperties.has('edgelessTool')) {
      // Handles cases where the tool is set/switched to PresentTool (e.g., initial activation or returning from another tool).
      // Similar to frame index changes, avoid forcing a viewport move if restoring after a pan.
      const currentToolIsPresentTool =
        this.edgelessTool.toolType === PresentTool;
      if (currentToolIsPresentTool) {
        const shouldForceMoveOnToolChange = !isRestoredAfterPan;
        this._moveToCurrentFrame(shouldForceMoveOnToolChange);
      }
    }
  }

  @state({
    hasChanged() {
      return true;
    },
  })
  accessor _currentFrameIndex = 0;

  private accessor _fullScreenMode = true;

  @state()
  private accessor _navigatorMode: NavigatorMode = 'fit';

  @property({ attribute: false })
  accessor containerWidth = 1920;

  @property({ type: Boolean })
  accessor frameMenuShow = false;

  @property()
  accessor setFrameMenuShow: (show: boolean) => void = () => {};

  @property()
  accessor setSettingMenuShow: (show: boolean) => void = () => {};

  @property({ type: Boolean })
  accessor settingMenuShow = false;
}

/**
 * Set while the browser leaves full screen, which takes a moment. Each
 * presentation has its own toolbar, so this is not a part of one.
 */
let leaving: Promise<void> | undefined;

/**
 * What outlives a toolbar, as each use of the hand tool replaces it. Editors
 * can be side by side.
 */
type PresentationState = {
  /** Whether the last presentation was ended, and not only paused. */
  hasEnded: boolean;
  /** Whether the editor filled the screen after the last change. */
  isFull?: boolean;
  /** Whether something on a frame does. */
  hasPart?: boolean;
  /** Counts the presentations of this editor. */
  run: number;
  /** The newest one. During a pause it is off the page. */
  toolbar?: PresentationToolbar;
  /** Shows these frames in place of all, until another one starts. */
  source?: { frames(): FrameBlockModel[]; onEnd(): void };
  /** Where the next toolbar goes on. */
  place?: Place;
  /** Runs while the hand tool moves the view. */
  pause?: AbortController;
};
const states = new WeakMap<object, PresentationState>();

/** Frames can be deleted or moved during a pause, so a number is not enough. */
type Place = {
  ids: string[];
  index: number;
  /** Chosen during the pause, so that it is not on the screen yet. */
  isChosen?: boolean;
};

/** The same frame. If it is gone, the next one that is left, or the last. */
function findPlace({ ids, index }: Place, now: string[]) {
  const order = [...ids.keys()];
  for (const at of [
    ...order.slice(index),
    ...order.slice(0, index).reverse(),
  ]) {
    // A plugin can show a frame more than once.
    const found = now.flatMap((id, i) => (id === ids[at] ? [i] : []));
    if (found.length) {
      return found.reduce((a, b) =>
        Math.abs(b - index) < Math.abs(a - index) ? b : a
      );
    }
  }
  return 0;
}

function isInside(inner: Node, outer: Node) {
  let node: Node | null = inner;
  while (node && node !== outer) {
    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }
  return !!node;
}

function endPresentation(state: PresentationState) {
  if (!state.hasEnded) {
    state.hasEnded = true;
    state.source?.onEnd();
  }
}

function leaveFullScreen() {
  const controller = new AbortController();
  // The browser can settle the call before it tells that the state changed.
  const left = new Promise<void>((resolve, reject) => {
    document.addEventListener(
      'fullscreenchange',
      () => {
        if (document.fullscreenElement) {
          // A video on the canvas was in full screen above it.
          document.exitFullscreen().catch(reject);
        } else {
          // First let the toolbars hear of it.
          setTimeout(resolve);
        }
      },
      { signal: controller.signal }
    );
    document.exitFullscreen().catch(reject);
  })
    .catch(console.error)
    .then(() => {
      controller.abort();
      if (leaving === left) {
        leaving = undefined;
      }
    });
  leaving = left;
}

function launchIntoFullscreen(element: Element, onEntered: () => void) {
  if (element.requestFullscreen) {
    element.requestFullscreen().then(onEntered).catch(console.error);
  } else if (
    'mozRequestFullScreen' in element &&
    element.mozRequestFullScreen instanceof Function
  ) {
    // Firefox
    element.mozRequestFullScreen();
  } else if (
    'webkitRequestFullscreen' in element &&
    element.webkitRequestFullscreen instanceof Function
  ) {
    // Chrome, Safari and Opera
    element.webkitRequestFullscreen();
  } else if (
    'msRequestFullscreen' in element &&
    element.msRequestFullscreen instanceof Function
  ) {
    // IE/Edge
    element.msRequestFullscreen();
  }
}
