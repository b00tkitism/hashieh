import { I18n } from '@affine/i18n';
import {
  menu,
  popMenu,
  popupTargetFromElement,
} from '@blocksuite/affine/components/context-menu';
import type { PointerEventState } from '@blocksuite/affine/std';
import { BaseTool, type GfxController } from '@blocksuite/affine/std/gfx';
import type { ExtensionType } from '@blocksuite/affine/store';
import { QuickToolExtension } from '@blocksuite/affine/widgets/edgeless-toolbar';
import { html } from 'lit';

import { drawn, fallbackIcon } from './action-menus';
import { type Tool, ToolRegistry } from './canvas-tool';

type Gesture = {
  tool: Tool;
  pointerId: number;
  /** The first event, until the plugin has it. */
  first?: PointerEvent;
};

/** The tool that an editor uses for the tools of plugins. */
function toolClass(registry: ToolRegistry): ExtensionType {
  return class PluginTool extends BaseTool<{ key?: string }> {
    static override readonly toolName = ToolRegistry.toolName;
    private tool?: Tool;
    private gesture?: Gesture;
    private readonly fingers = new Set<number>();
    private detach?: () => void;
    private listeners?: AbortController;

    override mounted() {
      this.detach = registry.attach(this.gfx);
    }

    override unmounted() {
      this.detach?.();
    }

    override activate({ key }: { key?: string }) {
      this.tool = key === undefined ? undefined : registry.get(key);
      if (!this.tool) {
        // For example, the editor returns from the hand tool to this one.
        queueMicrotask(() => {
          if (this.active && !this.tool) {
            registry.use(this.gfx);
          }
        });
        return;
      }
      const cursor$: { value: string } = this.gfx.cursor$;
      cursor$.value = this.tool.cursor;
      this.tool.activate(this.gfx);
    }

    override deactivate() {
      this.cancel();
      this.fingers.clear();
      const { tool } = this;
      this.tool = undefined;
      tool?.deactivate();
    }

    override pointerDown({ raw }: PointerEventState) {
      const { tool, gfx, fingers } = this;
      if (!tool) {
        return;
      }
      if (raw.pointerType === 'touch') {
        // Two fingers move the canvas.
        this.listen();
        fingers.add(raw.pointerId);
        if (fingers.size > 1) {
          this.cancel(raw);
          return;
        }
      }
      if (
        this.gesture ||
        raw.button !== 0 ||
        !raw.isPrimary ||
        (gfx.doc.readonly && !tool.readonly)
      ) {
        return;
      }
      this.gesture = { tool, pointerId: raw.pointerId, first: raw };
      if (raw.pointerType !== 'touch') {
        try {
          // Embedded pages would keep the events over them.
          this.std.host.setPointerCapture(raw.pointerId);
        } catch {
          // The pointer is already up.
        }
      }
      this.listen();
      this.begin();
    }

    override pointerMove({ raw }: PointerEventState) {
      if (!this.gesture && raw.pointerType !== 'touch') {
        this.tool?.pointer(this.gfx, 'hover', raw);
      }
    }

    override pointerOut({ raw }: PointerEventState) {
      const { host } = this.std;
      if (
        !this.gesture &&
        raw.pointerType !== 'touch' &&
        !host.contains(raw.relatedTarget as Node | null)
      ) {
        this.tool?.pointer(this.gfx, 'leave', raw);
      }
    }

    // Using a pane of a split view makes it the active one a little later.
    private begin() {
      const { gesture, gfx } = this;
      if (gesture?.first && gesture.tool.ready(gfx)) {
        const { first } = gesture;
        gesture.first = undefined;
        gesture.tool.pointer(gfx, 'down', first);
      }
      return !!gesture && !gesture.first;
    }

    private cancel(event?: PointerEvent) {
      const { gesture, gfx } = this;
      this.gesture = undefined;
      if (gesture && !gesture.first) {
        gesture.tool.pointer(gfx, 'cancel', event ?? this.last(gesture));
      }
      if (!this.fingers.size) {
        this.listeners?.abort();
        this.listeners = undefined;
      }
    }

    private last({ pointerId }: Gesture) {
      const { x, y } = this.controller.lastMouseViewPos$.peek();
      const { left, top } = this.gfx.viewport;
      return new PointerEvent('pointercancel', {
        pointerId,
        clientX: x + left,
        clientY: y + top,
      });
    }

    private listen() {
      if (this.listeners) {
        return;
      }
      this.listeners = new AbortController();
      const { signal } = this.listeners;
      const isOwn = ({ pointerId }: PointerEvent) =>
        this.gesture?.pointerId === pointerId;
      const end = (event: PointerEvent) => {
        this.fingers.delete(event.pointerId);
        if (event.type === 'pointerup' && isOwn(event) && this.begin()) {
          const { gesture } = this;
          this.gesture = undefined;
          gesture?.tool.pointer(this.gfx, 'up', event);
        }
        if (!this.gesture || isOwn(event)) {
          this.cancel(event);
        }
      };
      document.addEventListener(
        'pointermove',
        event => {
          if (isOwn(event) && this.begin()) {
            this.gesture?.tool.pointer(this.gfx, 'move', event);
          }
        },
        { signal }
      );
      document.addEventListener('pointerup', end, { signal });
      document.addEventListener('pointercancel', end, { signal });
    }
  };
}

function choose(registry: ToolRegistry, gfx: GfxController, key: string) {
  registry.use(gfx, registry.active(gfx) === key ? undefined : key);
}

// One button for all, since the toolbar counts its buttons to know whether they
// fit.
const button = (registry: ToolRegistry) =>
  QuickToolExtension('plugin-tools', ({ gfx }) => {
    const tools = registry.list();
    const { currentToolOption$ } = gfx.tool;
    // Render again when the user takes another tool.
    void currentToolOption$.value;
    const active = registry.active(gfx);
    const shown = tools.find(({ key }) => key === active);
    const single = tools.length === 1 ? tools[0] : undefined;
    const title =
      (shown ?? single)?.title ?? I18n.t('com.affine.plugins.title');
    const icon = (shown ?? single)?.icon;
    const actions = () =>
      tools.map(({ key, title, icon }) =>
        menu.action({
          name: title,
          prefix: drawn(icon ?? fallbackIcon),
          isSelected: key === active,
          select: () => choose(registry, gfx, key),
        })
      );
    const open = (event: Event) => {
      if (single) {
        choose(registry, gfx, single.key);
      } else {
        popMenu(popupTargetFromElement(event.currentTarget as HTMLElement), {
          options: { items: actions() },
        });
      }
    };
    return {
      type: ToolRegistry.toolName,
      enable: tools.length > 0,
      content: html`<edgeless-tool-icon-button
        data-testid="extension-canvas-tools"
        tabindex="0"
        aria-label=${title}
        aria-pressed=${String(!!shown)}
        aria-haspopup=${single ? 'false' : 'menu'}
        .tooltip=${title}
        .tooltipOffset=${17}
        .active=${!!shown}
        .iconContainerPadding=${6}
        .iconSize=${'24px'}
        @click=${open}
        @keydown=${(event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            open(event);
          }
        }}
      >
        ${drawn(icon ?? fallbackIcon, 24)}
      </edgeless-tool-icon-button>`,
      menu: single
        ? actions()[0]
        : menu.subMenu({
            name: I18n.t('com.affine.plugins.title'),
            options: { items: actions() },
          }),
    };
  });

export const canvasToolExtensions = (
  registry: ToolRegistry
): ExtensionType[] => [toolClass(registry), button(registry)];
