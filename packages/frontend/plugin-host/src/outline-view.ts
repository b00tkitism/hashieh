import type { EditorHost } from '@blocksuite/affine/std';
import type * as Y from 'yjs';

import { unavailable } from './access-session';
import { PluginError } from './errors';
import { abortable, awaitTables } from './lifetime';
import type { OutlineRow } from './outline-index';
import type { WorkspaceBinding } from './workspace';

export function pageView(binding: WorkspaceBinding, id: string, body?: Y.Doc) {
  if (binding.activeDocId !== id) return;
  const view = binding.view?.();
  const host = view?.host;
  if (
    view?.mode !== 'page' ||
    !host?.isConnected ||
    host.store.id !== id ||
    (body && host.store.spaceDoc !== body)
  )
    return;
  return host;
}

/** Same viewport center and heading height offset as the native outline.
 * Folded sections render with a zero-height box and must not become current. */
export function visibleHeading(host: EditorHost, rows: OutlineRow[]) {
  const editor = (host.parentElement ?? host).getBoundingClientRect();
  const height = host.ownerDocument.documentElement.clientHeight;
  const center =
    Math.min(height, Math.max(0, editor.top)) +
    Math.min(height, editor.height) / 2;
  let current: OutlineRow | undefined;
  const blocks = host.store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  for (const row of rows) {
    const block = host.view.getBlock(row.id);
    if (!block?.isConnected) continue;
    const rect = block.getBoundingClientRect();
    if (!rect.height) continue;
    if (rect.top - rect.height / 2 >= center) continue;
    const text = blocks.get(row.id)?.get('prop:text') as
      | { length?: number }
      | undefined;
    if (text?.length) current = row;
  }
  return current;
}

type Section = HTMLElement & {
  sectionCollapsed?: boolean;
  expandForNavigation?(): void;
  updateComplete?: Promise<unknown>;
};

export async function waitForView<T>(
  signal: AbortSignal,
  read: () => T | undefined
): Promise<T> {
  for (;;) {
    signal.throwIfAborted();
    const result = read();
    if (result !== undefined) return result;
    await abortable(
      signal,
      new Promise<void>(resolve => setTimeout(resolve, 30))
    );
  }
}

export async function revealSection(
  binding: WorkspaceBinding,
  id: string,
  body: Y.Doc,
  row: Pick<OutlineRow, 'id' | 'ancestors'>,
  signal: AbortSignal,
  check: () => void,
  authorize: () => Promise<void>,
  openBlock = false
) {
  const before = binding.activeDocId;
  const read = () => pageView(binding, id, body);
  await awaitTables(signal, async pending => {
    check();
    if (!read()) {
      if (!binding.openDoc) throw unavailable();
      await binding.waitForNavigation?.(pending);
      await authorize();
      check();
      pending.throwIfAborted();
      if (binding.activeDocId !== before && binding.activeDocId !== id)
        throw new PluginError('closed', 'The active note changed');
      if (!read())
        binding.openDoc(id, {
          mode: 'page',
          ...(openBlock ? { blockId: row.id } : {}),
        });
    }
    const host = await waitForView(pending, () => {
      check();
      if (
        binding.activeDocId &&
        binding.activeDocId !== before &&
        binding.activeDocId !== id
      )
        throw new PluginError('closed', 'The active note changed');
      const host = read();
      return host?.view.getBlock(row.id)?.isConnected ? host : undefined;
    });
    const stillHere = () => {
      pending.throwIfAborted();
      check();
      if (read() !== host) throw new PluginError('closed', 'Page view changed');
    };
    await authorize();
    await revealMountedSection(host, row, pending, stillHere);
  });
}

/** Reveal within one already verified editor. A vanished preview must never
 * fall back to navigation in the workbench behind it. */
export async function revealMountedSection(
  host: EditorHost,
  row: Pick<OutlineRow, 'id' | 'ancestors'>,
  pending: AbortSignal,
  stillHere: () => void
) {
  stillHere();
  const path = [];
  for (let it = row.ancestors; it; it = it.previous) path.unshift(it);
  for (const ancestor of path) {
    const section = host.view.getBlock(ancestor.id) as Section | null;
    if (
      !section?.expandForNavigation ||
      !(section.sectionCollapsed ?? ancestor.hidden)
    )
      continue;
    // Local expansion never changes the shared block, including for editors.
    section.expandForNavigation();
    if (section.updateComplete)
      await abortable(pending, section.updateComplete);
    stillHere();
  }
  const target = await waitForView(pending, () => {
    stillHere();
    const block = host.view.getBlock(row.id);
    if (block?.isConnected && block.getBoundingClientRect().height > 0)
      return block;
    return;
  });
  stillHere();
  target.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: 'instant',
  });
  if (
    typeof target.animate === 'function' &&
    !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
    target.animate(
      [{ background: 'rgba(30,150,235,.22)' }, { background: 'transparent' }],
      1000
    );
}
