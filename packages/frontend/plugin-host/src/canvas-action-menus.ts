import type { EditorHost } from '@blocksuite/affine/std';

import type { ActionItem } from './actions';
import { PluginError } from './errors';

type Registration = {
  id: string;
  placement: 'selection' | 'frame' | 'export';
  title: string;
  prepare(): (() => Promise<void>) | undefined;
};

const stale = () => new PluginError('stale', 'Open the canvas menu again');

/** Native toolbar rendering never calls an extension. Each click keeps the
 * registration and the selection from that particular editor. */
export class CanvasActionMenus {
  private readonly editors = new WeakMap<
    EditorHost,
    Map<string, Registration>
  >();
  constructor(private readonly redraw: () => void) {}

  add(editor: EditorHost, action: Registration) {
    const actions = this.editors.get(editor) ?? new Map<string, Registration>();
    if (actions.has(action.id))
      throw new PluginError('conflict', 'Canvas action already registered');
    if (actions.size >= 64)
      throw new PluginError('limit', 'Too many actions on this canvas');
    this.editors.set(editor, actions);
    actions.set(action.id, action);
    this.redraw();
    return () => {
      if (actions.get(action.id) !== action) return;
      actions.delete(action.id);
      this.redraw();
    };
  }

  menu(editor: EditorHost, placement: Registration['placement']) {
    const items: ActionItem[] = [];
    const calls = new Map<string, () => Promise<void>>();
    const actions = this.editors.get(editor);
    for (const action of actions?.values() ?? []) {
      if (action.placement !== placement) continue;
      const run = action.prepare();
      if (!run) continue;
      items.push({ id: action.id, title: action.title, aliases: [] });
      calls.set(action.id, async () => {
        if (actions?.get(action.id) !== action) throw stale();
        try {
          await run();
        } finally {
          this.redraw();
        }
      });
    }
    return {
      items,
      run: async (id: string) => {
        const call = calls.get(id);
        if (!call) throw stale();
        await call();
      },
    };
  }
}
