import type { GfxController, GfxModel } from '@blocksuite/affine/std/gfx';

import { unavailable } from './access-session';
import { missingLink } from './backlink-source';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import type { ReadableNote } from './note-reader';
import { outlineIndex } from './outline-index';
import { revealSection, waitForView } from './outline-view';
import type { WorkspaceBinding } from './workspace';

export async function revealLocation(
  binding: WorkspaceBinding,
  note: ReadableNote,
  resolve: () => { mode: 'page' | 'edgeless'; blockId: string },
  signal: AbortSignal,
  validateTarget: () => void,
  authorize: () => Promise<void>
) {
  const { id, body } = note;
  if (!binding.openDoc) throw unavailable();
  const location = resolve();
  if (!binding.view) {
    binding.openDoc(id, location);
    return;
  }
  let revision = binding.documentRevision(id);
  const check = () => {
    note.validate();
    validateTarget();
    const next = binding.documentRevision(id);
    if (next !== revision) {
      // A canvas can resize its notes during first render. Confirm the
      // actual link and its enclosing block after a concurrent change.
      const current = resolve();
      if (
        current.blockId !== location.blockId ||
        current.mode !== location.mode
      )
        throw missingLink();
      revision = next;
    }
  };
  if (location.mode === 'page') {
    const { target } = outlineIndex(body, location.blockId);
    if (!target) throw missingLink();
    await revealSection(
      binding,
      id,
      body,
      target,
      signal,
      check,
      authorize,
      true
    );
    return;
  }
  const before = binding.activeDocId;
  const current = () => {
    check();
    if (
      binding.activeDocId &&
      binding.activeDocId !== before &&
      binding.activeDocId !== id
    )
      throw new PluginError('closed', 'Active note changed');
    const view = binding.view?.();
    const host = view?.host;
    if (
      binding.activeDocId !== id ||
      view?.mode !== 'edgeless' ||
      !host?.isConnected ||
      host.store.id !== id ||
      host.store.spaceDoc !== body
    )
      return;
    const root = host.querySelector<HTMLElement & { gfx: GfxController }>(
      'affine-edgeless-root'
    );
    return root?.isConnected && root.gfx?.surface && root.gfx.doc === host.store
      ? root.gfx
      : undefined;
  };
  if (!current()) binding.openDoc(id, location);
  await awaitTables(signal, async pending => {
    const gfx = await waitForView(pending, () => {
      const found = current();
      if (found?.getElementById<GfxModel>(location.blockId)?.elementBound)
        return found;
      return;
    });
    await authorize();
    pending.throwIfAborted();
    if (current() !== gfx)
      throw new PluginError('closed', 'Canvas view changed');
    const bounds = gfx.getElementById<GfxModel>(location.blockId)?.elementBound;
    if (!bounds) throw missingLink();
    // An off-screen note may have no mounted element. Its model still has
    // the geometry the native whiteboard needs for viewport navigation.
    gfx.fitToScreen({
      bounds: [bounds],
      padding: [20, 20, 100, 20],
      smooth: false,
    });
  });
}
