import { z } from 'zod';

import {
  bindBoard,
  type BoardAccess,
  type BoardContext,
  type CanvasScene,
  openBoard,
} from './canvas-action-access';
import { kinds, type RenderOptions, renderSchema } from './canvas-schema';
import { toolStateAPI } from './canvas-tool-state';
import { confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { abortable, bounded, type Disposable } from './lifetime';
import { validId } from './reviewed-note';

type Target = {
  workspaceId: string;
  docId: string;
  ids: string[];
  signal: AbortSignal;
  file?: Blob;
};
const entry = {
  id: z.string().regex(/^[A-Za-z][\w.-]{0,63}$/),
  title: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .refine(
      text =>
        !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
          text
        )
    ),
  kinds: z.array(z.enum(kinds)).min(1).max(kinds.length).optional(),
  run: z.custom<(target: Target) => void | Promise<void>>(
    v => typeof v === 'function'
  ),
};
const spec = z.union([
  z
    .object({
      ...entry,
      placement: z.enum(['selection', 'frame']),
      write: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ...entry,
      placement: z.literal('export'),
      format: z.enum(['png', 'svg', 'pdf']),
    })
    .strict(),
]);
type Spec = z.infer<typeof spec>;

function selection(access: BoardAccess, spec: Spec) {
  const { scene } = access;
  const { gfx } = scene;
  access.validate();
  if (gfx.selection.editing) return;
  const ids = [...gfx.selection.selectedIds];
  if (!ids.length || ids.length > 128 || ids.some(id => !validId(id))) return;
  for (const id of ids) {
    const row = scene.element(id);
    if (!row || (spec.kinds && !spec.kinds.includes(row.kind))) return;
    if (spec.placement === 'frame' && row.kind !== 'frame') return;
    if (spec.placement !== 'export' && spec.write && row.locked) return;
  }
  return ids;
}

/** Do not include an embedded page or live external view in an approved
 * snapshot of a different document. Follow both native frame membership
 * and note children. Never expand to the full canvas for an empty selection. */
function exportable(scene: CanvasScene, ids: string[]) {
  const queue = ids.slice();
  const seen = new Set<string>();
  while (queue.length) {
    const id = queue.pop();
    if (!id) throw stale();
    if (seen.has(id)) continue;
    seen.add(id);
    if (seen.size > 2000)
      throw new PluginError('limit', 'Too many elements to export');
    const model = scene.gfx.getElementById(id) as {
      childIds?: string[];
    } | null;
    const block = scene.editor.store.getModelById(id);
    if (!model && !block) throw stale();
    if (block) {
      const { flavour } = block;
      if (
        flavour.startsWith('affine:embed-') ||
        flavour === 'affine:surface-ref'
      )
        throw new PluginError(
          'unavailable',
          'Open the embedded source to export it'
        );
      for (const child of block.children) queue.push(child.id);
    }
    for (const child of model?.childIds ?? []) queue.push(child);
  }
}

/** Watch the revision only while the host prepares an action. An extension's
 * own callback can be asynchronous and is allowed to change that document. */
function revision(access: BoardAccess, ids: string[], same: () => void) {
  const { scene, body } = access;
  const title = access.validate();
  const selected = ids.map(key => scene.gfx.getElementById(key));
  if (selected.some(item => !item))
    throw new PluginError('not_found', 'Unknown canvas element');
  let changed = false;
  const mark = () => {
    changed = true;
  };
  body.on('update', mark);
  const check = () => {
    if (
      changed ||
      access.validate() !== title ||
      selected.some(
        (item, index) => scene.gfx.getElementById(ids[index]) !== item
      )
    )
      throw stale();
    same();
  };
  return {
    title,
    check,
    async authorize() {
      await access.authorize();
      check();
    },
    dispose() {
      body.off('update', mark);
    },
  };
}

/** Both the programmatic render method and the native selection menu release
 * file bytes. They share the same review, access and revision checks. */
async function giveFile(
  access: BoardAccess,
  options: RenderOptions,
  action?: { title: string; same: () => void }
) {
  const { scene, context, session, signal, id } = access;
  const { ids, bounds, format = 'png' } = options;
  if (
    ids &&
    (ids.some(key => !validId(key)) || ids.length !== new Set(ids).size)
  )
    throw new PluginError('invalid', 'Expected distinct canvas elements');
  const held = revision(access, ids ?? [], () => action?.same());
  const { check, title, authorize } = held;
  const work = new AbortController();
  const pending = AbortSignal.any([signal, work.signal]);
  try {
    await authorize();
    const included =
      ids ?? scene.query({ bounds, limit: 2001 }).map(row => row.id);
    exportable(scene, included);
    const file = await confirmedChange(
      context,
      session,
      context.confirm,
      async () => ({
        proposal: {
          kind: 'canvas-export',
          doc: { id, title },
          action: action?.title,
          format,
          ids,
          bounds,
        },
        authorize,
        commit: async () => {
          check();
          const { renderCanvas } = await import('./canvas-render');
          check();
          const blob = await bounded(
            () =>
              abortable(
                pending,
                renderCanvas(
                  { ...scene, guard: check },
                  { ...options, signal: pending }
                )
              ),
            60000
          );
          await authorize();
          return blob;
        },
      })
    );
    if (file !== 'cancelled') check();
    return file;
  } finally {
    work.abort();
    held.dispose();
  }
}

async function invokeAction(access: BoardAccess, spec: Spec, ids: string[]) {
  const { context, signal, id, ws } = access;
  const same = () => {
    const now = selection(access, spec);
    if (
      !now ||
      now.length !== ids.length ||
      now.some((key, i) => ids[i] !== key)
    )
      throw stale();
  };
  same();
  let file: Blob | undefined;
  if (spec.placement === 'export') {
    const result = await giveFile(
      access,
      { ids, format: spec.format },
      { title: spec.title, same }
    );
    if (result === 'cancelled') return;
    file = result;
  } else {
    const held = revision(access, ids, same);
    try {
      await held.authorize();
      held.check();
    } finally {
      held.dispose();
    }
  }
  same();
  const action = context.entry.lifetime.timed('canvas:action', spec.run);
  const end = new AbortController();
  const running = AbortSignal.any([end.signal, signal]);
  const target = {
    workspaceId: ws.id,
    docId: id,
    ids: ids.slice(),
    signal: running,
    ...(file && { file }),
  };
  try {
    await bounded(
      () => abortable(running, Promise.resolve(action(target))),
      30000
    );
  } catch (error) {
    end.abort();
    throw error;
  }
}

function register(access: BoardAccess, spec: Spec): Disposable {
  const { scene, context } = access;
  let running = false;
  const remove = context.host.actions.board.add(scene.editor, {
    id: context.entry.manifest.id + '.board.' + spec.id,
    placement: spec.placement,
    title: spec.title,
    prepare() {
      if (access.signal.aborted || running) return;
      try {
        const ids = selection(access, spec);
        if (!ids) return;
        const models = ids.map(id => scene.gfx.getElementById(id));
        if (models.some(model => !model)) return;
        return async () => {
          if (
            access.signal.aborted ||
            models.some(
              (model, i) => scene.gfx.getElementById(ids[i]) !== model
            )
          )
            throw stale();
          if (running) throw new PluginError('busy', 'Canvas action running');
          running = true;
          try {
            await invokeAction(access, spec, ids);
          } finally {
            running = false;
          }
        };
      } catch {
        return;
      }
    },
  });
  return bindBoard(access, 'canvas:action', remove);
}

export function canvasActions(scene: CanvasScene, context?: BoardContext) {
  return {
    ...toolStateAPI(scene, context),
    async render(options: RenderOptions = {}) {
      const parsed = parse(renderSchema, options);
      const access = openBoard(scene, context, 'export', parsed.signal);
      try {
        const file = await giveFile(access, parsed);
        if (file === 'cancelled')
          throw new DOMException('Export cancelled', 'AbortError');
        access.validate();
        return file;
      } finally {
        access.dispose();
      }
    },
    registerAction(raw: unknown) {
      const action = parse(spec, raw);
      const access = openBoard(
        scene,
        context,
        action.placement === 'export'
          ? 'export'
          : action.write
            ? 'write'
            : 'observe'
      );
      try {
        return register(access, action);
      } catch (error) {
        access.dispose();
        throw error;
      }
    },
  };
}
