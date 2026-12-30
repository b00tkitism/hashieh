import type { EditorHost } from '@blocksuite/affine/std';
import type { GfxController } from '@blocksuite/affine/std/gfx';

import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { CanvasElement, Kind, Query } from './canvas-schema';
import type { ConfirmChange } from './confirmed-change';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { abortable, bounded, type Lifetime } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { isDenied } from './read-permission';

export type CanvasScene = {
  editor: EditorHost;
  gfx: GfxController;
  scope: Lifetime;
  guard: () => void;
  readonly: () => boolean;
  element(id: string): CanvasElement | undefined;
  query(options: Query): { id: string }[];
  elements(kind?: Kind): string[];
};
export type BoardContext = AccessContext & { confirm?: ConfirmChange };
export type BoardAccess = ReturnType<typeof openBoard>;

export function openBoard(
  scene: CanvasScene,
  context: BoardContext | undefined,
  mode: 'observe' | 'write' | 'export',
  signal?: AbortSignal
) {
  scene.guard();
  if (!context) throw unavailable();
  const { binding } = context.host;
  const ws = binding.current;
  const { editor, gfx } = scene;
  const { store } = editor;
  const id = store.id;
  const body = store.spaceDoc;
  if (!ws || ws.activeDocId !== id || !gfx.tool) throw unavailable();
  const controller = new AbortController();
  const pending = AbortSignal.any([
    controller.signal,
    scene.scope.signal,
    ...(signal ? [signal] : []),
  ]);
  const session = openAccess(
    context,
    ws,
    [
      'notes.read',
      'editor.observe',
      ...(mode === 'export'
        ? ['canvas.export' as const]
        : mode === 'write'
          ? ['workspace.write' as const]
          : []),
    ],
    pending,
    true
  );
  const { workspace } = session;
  const validate = () => {
    session.validate();
    scene.guard();
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    if (
      !meta ||
      meta.trash ||
      !binding.hasDocument(id) ||
      workspace.docCollection.docs.get(id)?.spaceDoc !== body ||
      binding.activeDocId !== id ||
      editor.store !== store ||
      store.spaceDoc !== body ||
      store.id !== id ||
      gfx.doc !== store ||
      isDenied(binding, workspace, id)
    )
      throw denied();
    if (mode === 'write' && scene.readonly())
      throw new PluginError('read_only', 'The canvas is read-only');
    return meta.title ?? '';
  };
  const dispose = () => {
    controller.abort();
    session.dispose();
  };
  try {
    validate();
  } catch (e) {
    dispose();
    throw e;
  }
  const authorize = async () => {
    validate();
    // A previous decision must not authorize delivery after invalidation.
    let dirty = false;
    const stop = binding.accessChanged.subscribe(() => {
      // The guard emits for a successful refresh too. These cached values
      // can veto an answer, never grant permission in place of a fresh one.
      const current = binding.access?.known(workspace, id);
      if (
        current?.read !== 'allowed' ||
        (mode === 'write' && current.write !== 'allowed') ||
        (mode === 'export' &&
          binding.access?.copy?.(workspace, id) !== 'allowed')
      )
        dirty = true;
    });
    const stopNote = binding.changes.subscribe(change => {
      if (change.docId === id && change.kind === 'access') dirty = true;
    });
    try {
      const action =
        mode === 'write'
          ? 'Doc_Update'
          : mode === 'export'
            ? 'Doc_Copy'
            : undefined;
      if (action && (!session.core.local || mode === 'write')) {
        const verify = async () =>
          binding.permission?.(workspace, action, id, 'fresh');
        const answer = session.core.local
          ? await abortable(session.signal, bounded(verify))
          : await session.request(verify);
        if (answer === false) throw denied();
        if (answer !== true)
          throw new PluginError(
            'offline',
            'Reconnect to confirm canvas permissions'
          );
      }
      await requireWorkspace(session);
      if (!(await readableSubset(session, [id])).has(id)) throw denied();
      validate();
      if (dirty) throw unavailable();
    } finally {
      stop();
      stopNote();
    }
  };
  return {
    scene,
    context,
    session,
    signal: session.signal,
    id,
    ws,
    body,
    validate,
    authorize,
    dispose,
  };
}

/** Bind menu entries and tool observers to this mount and to the session
 * that granted them, even if the user later returns to the same account. */
export function bindBoard(
  access: BoardAccess,
  kind: string,
  cleanup: () => void
) {
  const { scene, signal } = access;
  const remove = () => sub.dispose();
  const sub = scene.scope.add(() => {
    signal.removeEventListener('abort', remove);
    try {
      cleanup();
    } finally {
      access.dispose();
    }
  }, kind);
  if (signal.aborted) sub.dispose();
  else signal.addEventListener('abort', remove, { once: true });
  return sub;
}
