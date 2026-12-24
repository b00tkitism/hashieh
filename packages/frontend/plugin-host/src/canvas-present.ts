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
  readonly _frames: Frame[];
  _cachedIndex: number;
  _currentFrameIndex: number;
  updateComplete: Promise<unknown>;
  requestUpdate(): void;
  _exitPresentation(): void;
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

  const changes = new Signal<string | undefined>();
  const stops: (() => void)[] = [];
  let current: string | undefined;
  let bar: Bar | undefined;
  /** Whether the bar shows our frames. */
  let isOurs = false;
  /** Chosen while the hand tool has the canvas, when there is no bar. */
  let pending: number | undefined;
  /** Where the current frame was among ours when the hand tool came. */
  let place = 0;
  let ended = false;
  const end = () => {
    if (ended) {
      return;
    }
    ended = true;
    current = undefined;
    stops.forEach(stop => stop());
    registration.dispose();
    if (bar) {
      // From here on, the bar is AFFiNE's own again.
      Reflect.deleteProperty(bar, '_frames');
    }
    changes.emit(undefined);
  };
  const stop = () => {
    if (ended) {
      return;
    }
    const name = tool.currentToolName$.peek();
    end();
    if (name === toolName || name === 'pan') {
      if (bar) {
        // Also without its place on the page, as it leaves full screen.
        bar._exitPresentation();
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
    // A new bar shows a frame of its own before it knows ours.
    if (isOurs && bar?.isConnected && frame && frame.id !== current) {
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
      if (isOurs && !bar?.isConnected) {
        attach().catch(error => {
          console.error(error);
          stop();
        });
      }
      return;
    }
    place = bar?._currentFrameIndex ?? place;
    queueMicrotask(() => {
      const { toolType, options } = tool.currentToolOption$.peek();
      const isPaused =
        toolType?.toolName === 'pan' &&
        (holdsSpace || (options as { panning?: boolean })?.panning);
      if (toolType?.toolName !== toolName && !isPaused) {
        end();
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
    if (!bar?.isConnected) {
      pending = index;
    } else {
      // Entering full screen goes back to the cached one after a moment.
      bar._cachedIndex = index;
      bar._currentFrameIndex = index;
    }
  };
  /** AFFiNE makes a new bar each time that the hand tool gives way to it. */
  const attach = async () => {
    const deadline = Date.now() + barTimeout;
    let found: Bar | null | undefined;
    while (!found) {
      await frameOf();
      signal?.throwIfAborted();
      if (isOurs && (ended || tool.currentToolName$.peek() !== toolName)) {
        // It ended, or the hand tool is back. Then this runs again.
        return;
      }
      guard();
      if (ended || Date.now() > deadline) {
        throw new PluginError('unavailable', 'The presentation did not start');
      }
      const toolbar = editor.querySelector('edgeless-toolbar-widget');
      found = (toolbar?.shadowRoot ?? toolbar)?.querySelector<Bar>(
        'presentation-toolbar'
      );
    }
    bar = found;
    await found.updateComplete;
    signal?.throwIfAborted();
    guard();
    Object.defineProperty(found, '_frames', {
      configurable: true,
      get: listed,
    });
    const frames = listed();
    if (!isOurs) {
      isOurs = true;
      current = frames[first]?.id;
      pending ??= first;
    } else if (pending === undefined) {
      const index = frames.findIndex(({ id }) => id === current);
      if (index < 0) {
        // It was deleted meanwhile.
        pending = Math.max(0, Math.min(place, frames.length - 1));
      } else if (index !== found._currentFrameIndex) {
        pending = index;
      }
      // Otherwise the view stays where the user moved it: the bar shows a frame
      // anew also when it is told the same number.
    }
    if (pending !== undefined) {
      show(pending);
      pending = undefined;
    }
    found.requestUpdate();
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
    return bar as Bar;
  };
  const step = (by: number) => {
    const count = active()._frames.length;
    const index = (pending ?? (bar as Bar)._currentFrameIndex) + by;
    if (index >= 0 && index < count) {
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
      const index = active()._frames.findIndex(frame => frame.id === id);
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
