import { I18n } from '@affine/i18n';
import type { EditorHost } from '@blocksuite/affine/std';

import type { BlockExtra, ExtraGroup } from './native-block-extras';
import type { Target } from './targets';
import { notify } from './ui';

export function isExtraButton(target: EventTarget | null) {
  if (!(target instanceof HTMLButtonElement)) return false;
  const root = target.getRootNode();
  return (
    root instanceof ShadowRoot &&
    root.host instanceof HTMLElement &&
    root.host.dataset.nativeBlockExtra !== undefined
  );
}

type Pane = {
  editor: EditorHost;
  current(): boolean;
  target(id: string): Target | undefined;
};

const style = `
:host {
  display: block;
  max-inline-size: 100%;
  min-inline-size: 0;
  box-sizing: border-box;
  user-select: none;
  -webkit-user-select: none;
  white-space: normal;
  font: 400 14px/1.5 var(--affine-font-family, system-ui);
  color: var(--affine-v2-text-primary, CanvasText);
}
section {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  padding-block: 4px;
}
span, button {
  max-inline-size: 100%;
  min-inline-size: 0;
  box-sizing: border-box;
  overflow-wrap: anywhere;
  text-align: start;
}
.badge, button {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--affine-hover-color, #8882);
}
.badge { font-weight: 600 }
button {
  font: inherit;
  color: inherit;
  border: 1px solid var(--affine-v2-layer-insideBorder-border, #8886);
  min-block-size: 28px;
  cursor: pointer;
  touch-action: manipulation;
}
button[aria-pressed=true] { border-color: currentColor; font-weight: 600 }
button:hover { text-decoration: underline }
button:focus-visible { outline: 2px solid currentColor; outline-offset: -2px }
button[aria-busy=true] { cursor: progress }
@media (pointer: coarse), (max-width: 640px) {
  button { min-block-size: 44px; min-inline-size: min(44px, 100%) }
}
@media (forced-colors: active) {
  .badge { outline: 1px solid currentColor; outline-offset: -1px }
}
@media print { :host { display: none } }
`;

// Look up the native view in this editor's registry. A query by block ID in
// the DOM could also find a second copy in a nested preview or a synced note.
function native(editor: EditorHost, id: string) {
  const block = editor.view.getBlock(id);
  if (
    !block?.isConnected ||
    block.viewType !== 'display' ||
    block.host !== editor ||
    block.closest('editor-host') !== editor ||
    block.closest('affine-page-root')?.closest('editor-host') !== editor ||
    block.parentElement?.closest('affine-database,affine-table') ||
    block.closest('[inert],[hidden],[aria-hidden=true]')
  )
    return;
  return block.querySelector<HTMLElement>(':scope > .affine-block-component');
}

function whole(pane: Pane, id: string): Target | undefined {
  const at = pane.target(id);
  return at?.flavour.startsWith('affine:')
    ? { ...at, kind: 'block', offset: -1, length: 0, selected: '' }
    : undefined;
}

// Siblings of the renderer stay outside its rich text, caption and children.
// Shadow text also stays out of native DOM ranges that span several blocks.
function section(doc: Document, source: string, side: 'before' | 'after') {
  const box = doc.createElement('div');
  box.dataset.nativeBlockExtra = side;
  box.contentEditable = 'false';
  const shadow = box.attachShadow({ mode: 'open' });
  const css = doc.createElement('style');
  css.textContent = style;
  const row = doc.createElement('section');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', source);
  shadow.append(css, row);
  for (const name of [
    'keydown',
    'keypress',
    'keyup',
    'pointerdown',
    'pointerup',
    'touchstart',
    'touchend',
    'click',
    'dblclick',
  ]) {
    box.addEventListener(name, event => event.stopPropagation());
  }
  box.addEventListener('mousedown', event => {
    event.stopPropagation();
    event.preventDefault();
  });
  const text = (value?: string, badge = false) => {
    if (!value) return;
    const node = doc.createElement('span');
    if (badge) node.className = 'badge';
    node.dir = 'auto';
    node.textContent = value;
    row.append(node);
  };
  return { box, row, text };
}

function attach(
  pane: Pane,
  group: ExtraGroup,
  extra: BlockExtra,
  outer: HTMLElement
) {
  const { editor } = pane;
  const { blockId } = extra;
  const doc = editor.ownerDocument;
  const before = section(doc, group.source, 'before');
  const after = section(doc, group.source, 'after');
  before.text(extra.badge, true);
  before.text(extra.before);
  after.text(extra.after);
  const buttons = new Map<string, HTMLButtonElement>();
  const button = (id: string) => {
    const node = doc.createElement('button');
    node.type = 'button';
    node.dir = 'auto';
    node.onpointerdown = event => {
      // Preserve the note selection. In a split showing the same note twice,
      // only an explicit change of focus can transfer control to this pane.
      if (!pane.current()) node.focus({ preventScroll: true });
      if (event.pointerType === 'mouse') event.preventDefault();
    };
    node.onclick = () => {
      const at = whole(pane, blockId);
      if (!at || node.getAttribute('aria-busy') === 'true') return;
      const live = () => {
        if (
          !node.isConnected ||
          buttons.get(id) !== node ||
          !pane.current() ||
          native(editor, blockId) !== outer ||
          after.box.parentElement !== outer.parentElement
        )
          return false;
        const now = whole(pane, blockId);
        return now?.revision === at.revision && now.writable === at.writable;
      };
      node.setAttribute('aria-busy', 'true');
      const unavailable = () => {
        if (node.isConnected && !group.signal.aborted)
          notify(I18n['com.affine.plugins.action-unavailable']());
      };
      group
        .run(id, at, live, node.textContent ?? '')
        .then(ok => {
          if (!ok) unavailable();
        }, unavailable)
        .finally(() => node.removeAttribute('aria-busy'))
        .catch(console.error);
    };
    buttons.set(id, node);
    after.row.append(node);
    return node;
  };
  return {
    outer,
    update(at: Target) {
      for (const id of extra.actions ?? []) {
        const item = group.button(id, at);
        if (!item) {
          buttons.get(id)?.remove();
          buttons.delete(id);
          continue;
        }
        const node = buttons.get(id) ?? button(id);
        if (item.title !== node.textContent) node.textContent = item.title;
        if (item.active === undefined) node.removeAttribute('aria-pressed');
        else node.setAttribute('aria-pressed', String(item.active));
      }
      if (!group.visible() || !outer.isConnected) return;
      if (
        before.row.childElementCount &&
        before.box.parentElement !== outer.parentElement
      )
        outer.before(before.box);
      if (!after.row.childElementCount) after.box.remove();
      else if (after.box.parentElement !== outer.parentElement)
        outer.after(after.box);
    },
    remove() {
      before.box.remove();
      after.box.remove();
      buttons.clear();
    },
  };
}

function mount(pane: Pane, group: ExtraGroup) {
  const records = new Map<BlockExtra, ReturnType<typeof attach>>();
  const clear = () => {
    group.signal.removeEventListener('abort', clear);
    records.forEach(view => view.remove());
    records.clear();
  };
  group.signal.addEventListener('abort', clear, { once: true });
  return {
    clear,
    draw() {
      for (const row of group.blocks) {
        const previous = records.get(row);
        const outer = native(pane.editor, row.blockId);
        const at = outer && whole(pane, row.blockId);
        if (previous && (!at || previous.outer !== outer)) {
          previous.remove();
          records.delete(row);
        }
        if (!outer || !at || group.signal.aborted) continue;
        const view = records.get(row) ?? attach(pane, group, row, outer);
        records.set(row, view);
        view.update(at);
      }
    },
  };
}

/** A second pane owns separate buttons even when its note and IDs match. */
export class BlockExtraViews {
  private readonly views = new WeakMap<
    EditorHost,
    Map<ExtraGroup, ReturnType<typeof mount>>
  >();

  clear(editor: EditorHost) {
    this.views.get(editor)?.forEach(view => view.clear());
    this.views.delete(editor);
  }

  draw(pane: Pane, groups: Set<ExtraGroup>) {
    const { editor } = pane;
    const current =
      this.views.get(editor) ?? new Map<ExtraGroup, ReturnType<typeof mount>>();
    for (const [group, view] of current) {
      if (
        !groups.has(group) ||
        !group.visible() ||
        editor.store.id !== group.docId
      ) {
        view.clear();
        current.delete(group);
      }
    }
    for (const group of groups) {
      if (editor.store.id !== group.docId || !group.visible()) continue;
      const view = current.get(group) ?? mount(pane, group);
      current.set(group, view);
      view.draw();
    }
    if (current.size) this.views.set(editor, current);
    else this.views.delete(editor);
  }
}
