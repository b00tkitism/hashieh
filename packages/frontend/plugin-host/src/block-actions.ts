import type { EditorHost } from '@blocksuite/affine/std';

import { type AccessContext, revisionScope } from './access-session';
import { moveBlock } from './block-actions-move';
import { change, nativeStep } from './block-actions-native';
import {
  type ActionState,
  type BlockRequest,
  inspectBlock,
  invalid,
  requestSchema,
} from './block-actions-state';
import { type ConfirmChange, stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { inlineId } from './inline-types';
import { nativePage, type NativePageOptions as Options } from './native-page';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

type Version = {
  token: string;
  scope: string;
  editor: WeakRef<EditorHost>;
  grant?: AbortSignal;
  stamp: string;
};

/** A rendered line can receive a different ID when it turns into a list or
 * paragraph. Carry a single selection through that replacement. A listener
 * that selected something else during the edit keeps its newer selection. */
function keepSelection({ host }: AccessContext, { root, editor }: ActionState) {
  const [at, another] = host.actions.read();
  if (
    !at ||
    another ||
    at.id !== root.id ||
    at.doc !== editor.store.id ||
    (at.kind !== 'text' && at.kind !== 'block')
  )
    return;
  const { selection } = editor.std;
  const [before] = selection.value;
  if (!before || selection.value.length !== 1) return;
  return (id: string) => {
    if (
      id === root.id ||
      !editor.isConnected ||
      host.input.current() !== editor ||
      (selection.value.length &&
        (selection.value.length > 1 || selection.value[0] !== before))
    )
      return;
    try {
      const { workspace, doc, offset, length, kind } = at;
      host.actions.select?.([{ workspace, doc, id, offset, length, kind }]);
    } catch {
      // Synchronous observers can also remove the new line. Its action
      // already committed and must still complete the save.
    }
  };
}

/** A version describes one block in one open page and is consumed on request.
 * Replaying a move cannot silently duplicate a subtree, even if an interrupted
 * delivery left the original and the copy in their respective notes. */
export function blockActionsAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange
) {
  const withHandle = nativePage(data, context, get);
  const versions = new Map<string, Version>();
  const pending = new Set<string>();
  const scope = revisionScope(context, 'notes.read', () => versions.clear());
  function keyOf(ws: WorkspaceInfo, id: string, block: string) {
    if (!ws || typeof ws.id !== 'string' || !ws.id) throw invalid();
    checkId(ws, id);
    const key = JSON.stringify([ws.id, id, block]);
    if (pending.has(key))
      throw new PluginError('busy', 'A block action is already in progress');
    return key;
  }

  return {
    async get(
      ws: WorkspaceInfo,
      id: string,
      block: string,
      opts: Options = {}
    ) {
      context.check('notes.read');
      const blockId = parse(inlineId, block);
      keyOf(ws, id, blockId);
      return withHandle(ws, id, opts, 'read', async page => {
        const key = keyOf(page.session.workspace, id, blockId);
        const { editor, actions, types, stamp } = inspectBlock(
          context,
          page,
          blockId
        );
        const current = scope(page.session);
        let version = versions.get(key);
        if (
          !version ||
          version.stamp !== stamp ||
          version.scope !== current ||
          version.editor.deref() !== editor ||
          version.grant?.aborted
        ) {
          version = {
            token: crypto.randomUUID(),
            editor: new WeakRef(editor),
            scope: current,
            stamp,
            grant: actions.length
              ? context.host.grants.signal(context.entry, 'workspace.write')
              : undefined,
          };
        }
        versions.delete(key);
        versions.set(key, version);
        if (versions.size > 128) {
          const oldest = versions.keys().next();
          if (!oldest.done) versions.delete(oldest.value);
        }
        return { blockId, version: version.token, actions, types };
      });
    },
    async request(
      ws: WorkspaceInfo,
      id: string,
      raw: BlockRequest,
      opts: Options = {}
    ) {
      context.check('notes.read');
      context.check('workspace.write');
      const input = parse(requestSchema, raw);
      if (input.action === 'move-to-note' && input.destination === id)
        throw invalid();
      const key = keyOf(ws, id, input.blockId);
      const version = versions.get(key);
      if (!version || version.token !== input.version || version.grant?.aborted)
        throw stale();
      versions.delete(key);
      pending.add(key);
      try {
        return await withHandle(ws, id, opts, 'write', async from => {
          const read = () => {
            from.validate([], true);
            if (
              version.scope !== scope(from.session) ||
              !version.grant ||
              version.grant.aborted
            )
              throw stale();
            const value = inspectBlock(context, from, input.blockId);
            if (
              version.editor.deref() !== value.editor ||
              version.stamp !== value.stamp
            )
              throw stale();
            if (!value.actions.includes(input.action)) throw invalid();
            return value;
          };
          const state = read();
          if (input.action === 'move-to-note') {
            // Check cloud visibility before exposing whether a candidate
            // destination exists in the local document cache.
            await from.authorize([input.destination], true);
            read();
            const moved = await withHandle(
              from.session.workspace,
              input.destination,
              { signal: from.session.signal },
              'write',
              to => moveBlock(data, context, confirm, from, to, state, read)
            );
            return moved === 'cancelled'
              ? { status: 'cancelled' as const }
              : moved;
          }
          const step = await nativeStep(input);
          await from.authorize(state.tree.targets, true);
          const restore =
            input.action === 'turn-into'
              ? keepSelection(context, state)
              : undefined;
          const result = change(data, from, () => {
            from.validate(state.tree.targets, true);
            return step(from, read());
          });
          if (!from.session.signal.aborted) restore?.(result.blockId);
          await whenSaved(data, from.session.workspace, [id]);
          from.note.validate();
          return result;
        });
      } finally {
        pending.delete(key);
      }
    },
  };
}
