import { EdgelessLegacySlotIdentifier } from '@blocksuite/affine/blocks/surface';
import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';

import type { PresentOptions } from './canvas-schema';
import { toolNamed } from './canvas-tool';
import { PluginError } from './errors';
import { invoke, type Lifetime, Signal } from './lifetime';

type Frame = { id: string };
/** The parts of AFFiNE's own presentation bar that this uses. */
type Bar = HTMLElement & {
  /** What outlives a bar. */
  readonly _state: {
    hasEnded: boolean;
    source?: { frames(): Frame[]; onEnd(): void };
    place?: { ids: string[]; index: number; isChosen?: boolean };
  };
  readonly indexNow: number;
  _cachedIndex: number;
  _currentFrameIndex: number;
  updateComplete: Promise<unknown>;
  _exitPresentation(): void;
  /** Leaves full screen if anything is in it. */
  _toggleFullScreen(): void;
};
const toolName = 'frameNavigator';
const barTimeout = 5000;

const frameOf = () =>
  new Promise(resolve => {
    // Frames stop in a hidden window.
    const timer = setTimeout(done, 100);
    const frame = requestAnimationFrame(done);
    function done() {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      resolve(undefined);
    }
  });

/**
 * Show frames with AFFiNE's own presentation, so that its keys, bar, full
 * screen and background work as people know them.
 */
export async function present(
  {
    editor,
    gfx,
    guard,
    scope,
    frames: ordered,
  }: {
    editor: EditorHost;
    gfx: GfxController;
    guard: () => void;
    scope: Lifetime;
    /** All frames in presentation order. */
    frames: () => string[];
  },
  { frames: chosen, start, signal }: PresentOptions
) {
  const { tool } = gfx;
  signal?.throwIfAborted();
  if (tool.currentToolName$.peek() === toolName) {
    throw new PluginError('busy', 'A presentation is running');
  }
  const known = new Set(ordered());
  const unknown = [...(chosen ?? []), ...(start ? [start] : [])].find(
    id => !known.has(id)
  );
  if (unknown !== undefined) {
    throw new PluginError('not_found', `Unknown frame ${unknown}`);
  }
  const listed = (): Frame[] =>
    (chosen ?? ordered())
      .map(id => gfx.getElementById(id) as Frame | null)
      .filter(frame => !!frame);
  const first = start ? listed().findIndex(({ id }) => id === start) : 0;
  if (!listed().length || first < 0) {
    throw new PluginError(
      first < 0 ? 'invalid' : 'not_found',
      first < 0 ? 'The first frame is not among the frames' : 'No frame to show'
    );
  }

  /** AFFiNE makes a new bar each time that the hand tool gives way to it. */
  const barNow = () => {
    const toolbar = editor.querySelector('edgeless-toolbar-widget');
    return (toolbar?.shadowRoot ?? toolbar)?.querySelector<Bar>(
      'presentation-toolbar'
    );
  };

  const changes = new Signal<string | undefined>();
  const stops: (() => void)[] = [];
  let current: string | undefined;
  let bar: Bar | undefined;
  /** Whether the bar shows our frames. */
  let isOurs = false;
  /** Whether the bar ends it, which then leaves full screen by itself. */
  let isLeft = false;
  let ended = false;
  const end = () => {
    if (ended) {
      return;
    }
    ended = true;
    current = undefined;
    stops.forEach(stop => stop());
    registration.dispose();
    changes.emit(undefined);
  };
  /** Another tool ended it, and only the frames needed the full screen. */
  const leaveScreen = (asked: Bar) => {
    // If full screen is still on its way, the bar leaves it on arrival. It
    // takes the hand tool for a pause, also when that was chosen for good.
    asked._state.hasEnded = true;
    const { fullscreenElement: full } = document;
    if (full && (full.contains(editor) || editor.contains(full))) {
      asked._toggleFullScreen();
    }
  };
  const stop = () => {
    if (ended) {
      return;
    }
    const name = tool.currentToolName$.peek();
    // The screen can be full before the bar shows our frames.
    const asked = bar ?? barNow();
    end();
    if (name === toolName || name === 'pan') {
      if (asked) {
        // Also without its place on the page, as it leaves full screen.
        asked._exitPresentation();
      } else {
        tool.setTool(toolNamed(gfx, 'default'));
      }
    }
  };
  const registration = scope.add(stop);

  const { navigatorFrameChanged } = editor.std.get(
    EdgelessLegacySlotIdentifier
  );
  const shown = navigatorFrameChanged.subscribe(frame => {
    // The bar shows its first frame before it knows ours.
    if (isOurs && frame && frame.id !== current) {
      current = frame.id;
      changes.emit(current);
    }
  });
  stops.push(() => shown.unsubscribe());

  // Its keys work without a click on the canvas, and not in a field elsewhere.
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && !editor.contains(focused)) {
    focused.blur();
  }
  editor.std.event.active = true;
  tool.setTool(toolNamed(gfx, toolName));
  if (tool.currentToolName$.peek() !== toolName) {
    end();
    throw new PluginError('unavailable', 'The presentation did not start');
  }

  // The hand tool, for the space bar and the middle button, comes back.
  let holdsSpace = false;
  const controller = new AbortController();
  stops.push(() => controller.abort());
  for (const type of ['keydown', 'keyup']) {
    document.addEventListener(
      type,
      event => {
        if ((event as KeyboardEvent).code === 'Space') {
          holdsSpace = type === 'keydown';
        }
      },
      { capture: true, signal: controller.signal }
    );
  }
  const follow = tool.currentToolName$.subscribe(name => {
    if (name === toolName) {
      return;
    }
    // Another tool takes it off the page.
    const asked = bar ?? barNow();
    queueMicrotask(() => {
      const { toolType, options } = tool.currentToolOption$.peek();
      const isPaused =
        toolType?.toolName === 'pan' &&
        (holdsSpace || (options as { panning?: boolean })?.panning);
      if (toolType?.toolName !== toolName && !isPaused) {
        end();
        if (asked && !isLeft) {
          leaveScreen(asked);
        }
      }
    });
  });
  stops.push(follow);
  if (signal) {
    signal.addEventListener('abort', stop, { signal: controller.signal });
  }

  // The system's Back button on Android closes open dialogs.
  const back = document.createElement('dialog');
  back.open = true;
  back.style.display = 'none';
  back.addEventListener('cancel', event => {
    event.preventDefault();
    stop();
  });
  document.body.append(back);
  stops.push(() => back.remove());

  const show = (index: number) => {
    const shownBar = tool.currentToolName$.peek() === toolName && barNow();
    if (shownBar) {
      // Entering full screen goes back to the cached one after a moment.
      shownBar._cachedIndex = index;
      shownBar._currentFrameIndex = index;
    } else {
      // The next bar goes on from here.
      (bar as Bar)._state.place = {
        ids: listed().map(({ id }) => id),
        index,
        isChosen: true,
      };
    }
  };
  const attach = async () => {
    const deadline = Date.now() + barTimeout;
    let found: Bar | null | undefined;
    while (!found) {
      await frameOf();
      signal?.throwIfAborted();
      guard();
      if (ended || Date.now() > deadline) {
        throw new PluginError('unavailable', 'The presentation did not start');
      }
      found = barNow();
    }
    await found.updateComplete;
    signal?.throwIfAborted();
    guard();
    bar = found;
    if (ended) {
      return;
    }
    let last = listed();
    bar._state.source = {
      frames: () => {
        // The bar can ask once more after the canvas has closed.
        if (!ended) {
          last = listed();
        }
        return last;
      },
      onEnd: () => {
        const name = tool.currentToolName$.peek();
        isLeft = name === toolName || name === 'pan';
        // The bar can show other frames from here on.
        isOurs = false;
        // This can be in the middle of a change of the tool.
        queueMicrotask(end);
      },
    };
    isOurs = true;
    current = listed()[first]?.id;
    show(first);
    await found.updateComplete;
  };
  try {
    await attach();
  } catch (error) {
    stop();
    throw error;
  }

  const active = () => {
    if (ended) {
      throw new PluginError('closed', 'The presentation has ended');
    }
    guard();
  };
  const step = (by: number) => {
    active();
    const index = (barNow() ?? (bar as Bar)).indexNow + by;
    if (index >= 0 && index < listed().length) {
      show(index);
      return true;
    }
    return false;
  };
  return {
    /** The frame on screen. Nothing once the presentation has ended. */
    get current() {
      return current;
    },
    next: () => step(1),
    previous: () => step(-1),
    goTo(id: string) {
      active();
      const index = listed().findIndex(frame => frame.id === id);
      if (index < 0) {
        throw new PluginError('not_found', 'Unknown frame');
      }
      show(index);
    },
    onDidChange(fn: (id?: string) => void) {
      active();
      return scope.add(
        changes.subscribe(id =>
          invoke(() => fn(id), 'Presentation listener failed')
        )
      );
    },
    dispose: stop,
  };
}
