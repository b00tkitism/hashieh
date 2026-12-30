import type { PresentationToolbar } from '@blocksuite/affine/blocks/frame';
import type { EditorHost } from '@blocksuite/affine/std';
import { effect } from '@preact/signals-core';
import { z } from 'zod';

import {
  bindBoard,
  type BoardAccess,
  type BoardContext,
  type CanvasScene,
  openBoard,
} from './canvas-action-access';
import { ToolRegistry } from './canvas-tool';
import { parse, PluginError } from './errors';
import { type Disposable, Signal } from './lifetime';

type ToolName =
  | 'select'
  | 'pan'
  | 'brush'
  | 'highlighter'
  | 'eraser'
  | 'connector'
  | 'shape'
  | 'text'
  | 'note'
  | 'frame'
  | 'template'
  | 'present'
  | 'extension'
  | 'other';
type ToolState = {
  tool: ToolName;
  ownTool?: string;
  readonly: boolean;
  editing: boolean;
  selection: string[];
  presentation: { frameId?: string } | null;
};
type Change =
  | 'initial'
  | 'tool'
  | 'selection'
  | 'editing'
  | 'readonly'
  | 'present'
  | 'frame'
  | 'end';
type Update =
  | { status: 'ready'; state: ToolState; changes: Change[] }
  | {
      status: 'unavailable';
      code:
        | 'offline'
        | 'timeout'
        | 'permission_denied'
        | 'limit'
        | 'unavailable';
    };

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.infer<typeof options>;

const tools = new Map<string, ToolName>([
  ['default', 'select'],
  ['pan', 'pan'],
  ['brush', 'brush'],
  ['highlighter', 'highlighter'],
  ['eraser', 'eraser'],
  ['connector', 'connector'],
  ['shape', 'shape'],
  ['text', 'text'],
  ['affine:note', 'note'],
  ['frame', 'frame'],
  ['template', 'template'],
  ['frameNavigator', 'present'],
  [ToolRegistry.toolName, 'extension'],
]);

// The frame event comes from the same standard scope as its native toolbar.
const frames = new WeakMap<EditorHost, string>();
const shown = new Signal<EditorHost>();
export function presentedFrame(editor: EditorHost, id?: string) {
  if (id) frames.set(editor, id);
  else frames.delete(editor);
  shown.emit(editor);
}

function temporaryPan(gfx: CanvasScene['gfx'], options: unknown) {
  return !!(
    (options as { panning?: boolean } | undefined)?.panning ||
    gfx.keyboard?.spaceKey$?.peek()
  );
}

/** A pan only pauses presentation when it was entered from the navigator.
 * Keep this independent of subscribers, including late arrivals. */
export function trackPresentation(editor: EditorHost, gfx: CanvasScene['gfx']) {
  const follow = effect(() => {
    const { toolType, options } = gfx.tool.currentToolOption$.value;
    const name = toolType?.toolName;
    if (name === 'frameNavigator') return;
    if (name === 'pan' && temporaryPan(gfx, options)) return;
    if (frames.has(editor)) presentedFrame(editor);
  });
  return () => {
    follow();
    presentedFrame(editor);
  };
}

function currentFrame(scene: CanvasScene) {
  const toolbar = scene.editor.querySelector('edgeless-toolbar-widget');
  const bar = (
    toolbar?.shadowRoot ?? toolbar
  )?.querySelector<PresentationToolbar>('presentation-toolbar');
  let id = frames.get(scene.editor);
  if (bar && !bar._state.hasEnded) {
    const index = bar.indexNow;
    id =
      bar._state.source?.frames()[index]?.id ??
      scene.elements('frame')[index] ??
      id;
  }
  return id && scene.element(id)?.kind === 'frame' ? id : undefined;
}

function read(access: BoardAccess): ToolState {
  access.validate();
  const { scene, context } = access;
  const { gfx } = scene;
  const tool = tools.get(gfx.tool.currentToolName$.peek()) ?? 'other';
  const key = context.host.binding.tools.active(gfx);
  const own = context.entry.manifest.id + '/';
  const ownTool = key?.startsWith(own) ? key.slice(own.length) : undefined;
  const selection = [...gfx.selection.selectedIds];
  if (selection.length > 128)
    throw new PluginError('limit', 'Too many selected elements');
  const hand =
    tool === 'pan' &&
    frames.has(scene.editor) &&
    temporaryPan(gfx, gfx.tool.currentToolOption$.peek()?.options);
  const frameId = tool === 'present' || hand ? currentFrame(scene) : undefined;
  return {
    tool,
    ...(ownTool && { ownTool }),
    readonly: scene.readonly(),
    editing: gfx.selection.editing,
    selection,
    presentation:
      tool === 'present' || (hand && frameId)
        ? frameId
          ? { frameId }
          : {}
        : null,
  };
}

function difference(before: ToolState | undefined, row: ToolState) {
  const changes: Change[] = [];
  if (!before) changes.push('initial');
  if (before && (before.tool !== row.tool || before.ownTool !== row.ownTool))
    changes.push('tool');
  if (before && before.readonly !== row.readonly) changes.push('readonly');
  if (before && before.editing !== row.editing) changes.push('editing');
  if (
    before &&
    (before.selection.length !== row.selection.length ||
      before.selection.some((id, i) => row.selection[i] !== id))
  )
    changes.push('selection');
  if (row.presentation && !before?.presentation) changes.push('present');
  if (
    row.presentation?.frameId &&
    before?.presentation?.frameId !== row.presentation.frameId
  )
    changes.push('frame');
  if (!row.presentation && before?.presentation) changes.push('end');
  return changes;
}

export function toolStateAPI(scene: CanvasScene, context?: BoardContext) {
  let watching = 0;
  return {
    async toolState(opts: Options = {}) {
      const access = openBoard(
        scene,
        context,
        'observe',
        parse(options, opts).signal
      );
      try {
        await access.authorize();
        return read(access);
      } finally {
        access.dispose();
      }
    },
    watchTools(fn: (event: Update) => void, opts: Options = {}): Disposable {
      if (typeof fn !== 'function')
        throw new PluginError('invalid', 'Expected a tool listener');
      if (watching >= 8)
        throw new PluginError('limit', 'Too many tool listeners');
      const access = openBoard(
        scene,
        context,
        'observe',
        parse(options, opts).signal
      );
      const { signal, session } = access;
      const { binding } = access.context.host;
      const { gfx, editor } = scene;
      const deliver = access.context.entry.lifetime.timed('canvas:tools', fn);
      const off: Array<() => void> = [];
      let stopped = false;
      let dirty = false;
      let running = false;
      let queued = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let before: ToolState | undefined;
      let failure: string | undefined;
      watching++;
      const sub = bindBoard(access, 'canvas:tools', () => {
        stopped = true;
        watching--;
        clearTimeout(timer);
        before = undefined;
        for (const clear of off) clear();
      });
      const publish = (event: Update) => {
        if (stopped || signal.aborted) return;
        try {
          deliver(structuredClone(event));
        } catch {
          /* Reported by the extension lifetime. */
        }
      };
      const schedule = () => {
        if (stopped) return;
        dirty = true;
        if (!queued && !running) {
          queued = true;
          clearTimeout(timer);
          timer = setTimeout(run, 20);
        }
      };
      function run() {
        if (stopped) return;
        running = true;
        dirty = false;
        queued = false;
        void access
          .authorize()
          .then(() => {
            if (dirty || stopped || signal.aborted) return;
            const state = read(access);
            const changes = difference(before, state);
            before = state;
            failure = undefined;
            if (changes.length) publish({ status: 'ready', state, changes });
          })
          .catch(error => {
            if (dirty || stopped || signal.aborted) return;
            before = undefined;
            const value =
              error instanceof PluginError ? error.code : 'unavailable';
            const code =
              value === 'offline' ||
              value === 'timeout' ||
              value === 'permission_denied' ||
              value === 'limit'
                ? value
                : 'unavailable';
            if (code !== failure) publish({ status: 'unavailable', code });
            failure = code;
            if (code === 'permission_denied' || value === 'closed')
              sub.dispose();
          })
          .finally(() => {
            running = false;
            if (stopped) return;
            if (dirty) schedule();
            else if (!session.core.local) timer = setTimeout(run, 15000);
          });
      }
      try {
        off.push(
          effect(() => {
            void gfx.tool.currentToolOption$.value;
            schedule();
          })
        );
        off.push(gfx.tool.currentToolName$.subscribe(schedule));
        off.push(editor.store.readonly$.subscribe(schedule));
        const selection = gfx.selection.slots.updated.subscribe(schedule);
        off.push(() => selection.unsubscribe());
        off.push(
          shown.subscribe(next => {
            if (next === editor) schedule();
          })
        );
        off.push(binding.accessChanged.subscribe(schedule));
        off.push(
          binding.changes.subscribe(change => {
            if (
              change.docId === access.id &&
              change.kind !== 'content' &&
              change.kind !== 'metadata'
            )
              schedule();
          })
        );
        for (const type of ['offline', 'online']) {
          globalThis.addEventListener?.(type, schedule);
          off.push(() => globalThis.removeEventListener?.(type, schedule));
        }
        schedule();
        return sub;
      } catch (error) {
        sub.dispose();
        throw error;
      }
    },
  };
}
