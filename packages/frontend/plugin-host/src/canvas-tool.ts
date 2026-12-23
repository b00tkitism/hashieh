import type { GfxController, ToolType } from '@blocksuite/affine/std/gfx';
import { signal } from '@preact/signals-core';
import { z } from 'zod';

import { parse, PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { icon } from './manifest';

type Point = [number, number];
type Phase = 'down' | 'move' | 'up' | 'cancel' | 'hover' | 'leave';
type Sample = { point: Point; pressure: number };
/** What a plugin gets for each step of a pointer. */
export type ToolPointer<Canvas> = Sample & {
  phase: Phase;
  canvas: Canvas;
  client: Point;
  pointerType: string;
  modifiers: { alt: boolean; ctrl: boolean; meta: boolean; shift: boolean };
  readonly hit?: string;
  coalesced: Sample[];
};
export type ToolSpec<Canvas> = {
  id: string;
  title: string;
  icon?: string;
  cursor?: string;
  readonly?: boolean;
  onPointer(event: ToolPointer<Canvas>): void;
  onActivate?(canvas: Canvas): void;
  onDeactivate?(): void;
};
const fields = z
  .object({
    id: z.string().regex(/^[\w.-]{1,100}$/),
    title: z.string().trim().min(1).max(100),
    icon: icon.optional(),
    cursor: z.string().min(1).max(4096).optional(),
    readonly: z.boolean().optional(),
    onPointer: z.function(),
    onActivate: z.function().optional(),
    onDeactivate: z.function().optional(),
  })
  .strict();

/** One tool of a plugin, for any editor. */
export type Tool = {
  /** The plugin and the ID that it chose. */
  key: string;
  title: string;
  icon?: string;
  cursor: string;
  readonly: boolean;
  /** Whether the plugin can use this editor now, see `CanvasAccess.current`. */
  ready(gfx: GfxController): boolean;
  pointer(gfx: GfxController, phase: Phase, event: PointerEvent): void;
  activate(gfx: GfxController): void;
  deactivate(): void;
};

/** The editor compares the classes of its tools. */
export function toolNamed({ tool }: GfxController, toolName: string) {
  return tool.get({ toolName } as ToolType).constructor as unknown as ToolType;
}

/**
 * BlockSuite reads its tools and toolbar buttons once, when an editor opens.
 * One tool of the host therefore stands for all those of plugins, and this list
 * says what it does.
 */
export class ToolRegistry {
  static readonly toolName = 'affine-plugin-tool';
  private readonly tools = new Map<string, Tool>();
  private readonly users = new Set<GfxController>();
  /** For the toolbar, which follows signals. */
  private readonly changes = signal(0);

  get(key: string) {
    return this.tools.get(key);
  }
  /** Follows changes when called while the toolbar renders. */
  list() {
    return this.changes.value >= 0 ? [...this.tools.values()] : [];
  }
  /** The plugin tool that an editor uses. */
  active(gfx: GfxController) {
    // A canvas that was built without tools has no controller for them.
    const tool = gfx.tool as GfxController['tool'] | undefined;
    const { toolType, options } = tool?.currentToolOption$.peek() ?? {};
    return toolType?.toolName === ToolRegistry.toolName
      ? (options as { key?: string } | undefined)?.key
      : undefined;
  }
  use(gfx: GfxController, key?: string) {
    const type = toolNamed(gfx, key ? ToolRegistry.toolName : 'default');
    gfx.tool.setTool(type, key ? { key } : undefined);
  }
  /** An editor can use the tools until the returned function is called. */
  attach(gfx: GfxController) {
    this.users.add(gfx);
    return () => {
      this.users.delete(gfx);
    };
  }
  add(tool: Tool) {
    if (this.tools.has(tool.key)) {
      throw new PluginError('conflict', 'A tool with this ID exists');
    }
    this.tools.set(tool.key, tool);
    this.changes.value++;
    return () => {
      // This cancels what the tool is doing.
      for (const gfx of this.users) {
        if (this.active(gfx) === tool.key) {
          this.use(gfx);
        }
      }
      this.tools.delete(tool.key);
      this.changes.value++;
    };
  }
}

type CanvasView = {
  toCanvas(point: Point): Point;
  query(options: { point: Point; limit: number }): { id: string }[];
};

/** `canvasOf` gives the plugin's canvas for an editor, if that is on screen. */
export function pluginTool<Canvas extends CanvasView>(
  plugin: string,
  spec: ToolSpec<Canvas>,
  canvasOf: (gfx: GfxController) => Canvas | undefined,
  lifetime: Lifetime
): Tool {
  const { id, title, icon, cursor, readonly } = parse(fields, spec);
  const call = (run: () => unknown) => {
    // A plugin that has stopped cannot do anything with these.
    if (!lifetime.disposed) {
      try {
        run();
      } catch (error) {
        lifetime.report(`canvas tool ${id}`, error);
      }
    }
  };
  return {
    key: `${plugin}/${id}`,
    title,
    icon,
    cursor: cursor ?? 'crosshair',
    readonly: !!readonly,
    ready: gfx => !lifetime.disposed && !!canvasOf(gfx),
    pointer(gfx, phase, event) {
      const canvas = lifetime.disposed ? undefined : canvasOf(gfx);
      if (!canvas) {
        return;
      }
      const sample = ({ clientX, clientY, pressure }: PointerEvent) => ({
        point: canvas.toCanvas([clientX, clientY]),
        pressure,
      });
      const { clientX, clientY, pointerType } = event;
      const moved = phase === 'move' ? event.getCoalescedEvents?.() : [];
      const now = sample(event);
      call(() =>
        spec.onPointer({
          ...now,
          phase,
          canvas,
          client: [clientX, clientY],
          pointerType,
          modifiers: {
            alt: event.altKey,
            ctrl: event.ctrlKey,
            meta: event.metaKey,
            shift: event.shiftKey,
          },
          coalesced: moved?.length ? moved.map(sample) : [now],
          // Most tools do not need it for most events.
          get hit() {
            return canvas.query({ point: now.point, limit: 1 })[0]?.id;
          },
        })
      );
    },
    activate(gfx) {
      const canvas = lifetime.disposed ? undefined : canvasOf(gfx);
      if (canvas) {
        call(() => spec.onActivate?.(canvas));
      }
    },
    deactivate: () => call(() => spec.onDeactivate?.()),
  };
}
