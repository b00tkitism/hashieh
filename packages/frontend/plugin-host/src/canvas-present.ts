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
  const stop = () => {
    if (ended) {
      return;
    }
    const name = tool.currentToolName$.peek();
    end();
    if (name === toolName || name === 'pan') {
      if (bar?.isConnected) {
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
    // The bar shows its first frame before it knows ours.
    if (bar && frame && frame.id !== current) {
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
    if (bar) {
      // Entering full screen goes back to the cached one after a moment.
      bar._cachedIndex = index;
      bar._currentFrameIndex = index;
    }
  };
  try {
    const deadline = Date.now() + barTimeout;
    let found: Bar | null | undefined;
    while (!found) {
      await frameOf();
      signal?.throwIfAborted();
      guard();
      if (ended || Date.now() > deadline) {
        throw new PluginError('unavailable', 'The presentation did not start');
      }
      const toolbar = editor.querySelector('edgeless-toolbar-widget');
      found = (toolbar?.shadowRoot ?? toolbar)?.querySelector<Bar>(
        'presentation-toolbar'
      );
    }
    await found.updateComplete;
    signal?.throwIfAborted();
    guard();
    bar = found;
    Object.defineProperty(bar, '_frames', {
      configurable: true,
      get: listed,
    });
    current = listed()[first]?.id;
    show(first);
    await bar.updateComplete;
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
    const index = (bar as Bar)._currentFrameIndex + by;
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
