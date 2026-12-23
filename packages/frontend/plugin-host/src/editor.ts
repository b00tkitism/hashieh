import { I18n } from '@affine/i18n';
import {
  BlockSelection,
  type EditorHost,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/affine/std';
import { Text } from '@blocksuite/affine/store';
import { html } from 'lit';
import type * as Y from 'yjs';

import type { Source } from './actions';
import { canvasTools } from './canvas-native';
import { errorText, PluginError } from './errors';
import type { Host } from './host';
import { isField } from './keybindings';
import {
  blockRevision,
  isSameSelection,
  isTargetValid,
  isWritable,
  type Target,
} from './targets';
import { notify } from './ui';

/** How long a pane may take to become the active one after its first key. */
const activationTimeout = 1000;

const fallbackIcon = 'M5 5h14v14H5zM8 12h8m-4-4v8';
const icon = (path = fallbackIcon) =>
  html` <svg
    width="20"
    height="20"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.75"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d=${path}></path>
  </svg>`;
type Toolbar = { host: EditorHost; getCurrentModel(): { id: string } | null };
type Slash = { std: { host: EditorHost }; model: { id: string } };
type Key = { identifierName: string; variant: string };
type Container = {
  getFactory(
    key: Key
  ): ((provider: unknown) => { config: { actions: unknown[] } }) | undefined;
  addFactory(
    key: Key,
    factory: (provider: unknown) => unknown,
    options?: { override: boolean }
  ): void;
};

// Editable content that is not BlockSuite's, in a block that is not editable.
// Plugins can put a whole editor into their blocks.
function isOwnText(element: HTMLElement) {
  if (!element.isContentEditable) {
    return false;
  }
  const root = element.closest(
    '[contenteditable]:not([contenteditable=false])'
  );
  return (
    element.getRootNode() !== document ||
    (!!root?.parentElement
      ?.closest('[contenteditable=false],editor-host')
      ?.matches('[contenteditable=false]') &&
      !root.matches('[data-v-root]') &&
      !root.querySelector('[data-v-root]'))
  );
}

type Command = ReturnType<Host['actions']['list']>[number];
type Execute = (...targets: Target[]) => Promise<unknown>;
type Badges = Map<string, HTMLButtonElement>;

// The only place the stable actions API knows the pinned editor's DI variants.
// Query on menu open so toggling a stable action never remounts an editor.
export class EditorBridge {
  private readonly editors = new Set<EditorHost>();
  private readonly badges = new Map<EditorHost, Badges>();
  /** The DI containers of editors that can be edited, not of previews. */
  private readonly surfaces = new WeakSet<object>();
  private frame = 0;
  private lastFocused?: EditorHost;

  constructor(private readonly host: Host) {
    const { actions, binding } = host;
    actions.anchor = id =>
      this.current()?.querySelector<HTMLElement>(
        `[data-block-id="${CSS.escape(id)}"]`
      ) ?? undefined;
    binding.editor = doc => {
      const current = this.current();
      return current?.store.spaceDoc === doc
        ? { store: current.store, Text, canvas: canvasTools }
        : undefined;
    };
    binding.editors = doc => {
      const stores = [...this.editors]
        .filter(editor => editor.store.spaceDoc === doc && this.isNote(editor))
        .map(({ store }) => store);
      const inUse = this.current()?.store;
      return stores.sort((a, b) => +(b === inUse) - +(a === inUse));
    };
    actions.canWrite = () => {
      const editor = this.current();
      return !!editor && this.writable(editor);
    };
    actions.read = () => {
      const editor = this.current();
      return editor ? this.selected(editor) : [];
    };
    actions.select = at => {
      const editor = this.current();
      const target = editor && this.target(editor, at.id);
      if (
        !editor ||
        !target ||
        target.doc !== at.doc ||
        target.workspace !== at.workspace
      ) {
        throw new PluginError(
          'stale',
          'Selection belongs to a different document or block'
        );
      }
      const { selection } = editor.std;
      const { id: blockId, offset: index, length } = at;
      if (index === -1 && length === 0) {
        selection.setGroup('note', [
          selection.create(BlockSelection, { blockId }),
        ]);
        return;
      }
      const text = editor.store.getBlock(blockId)?.model.text;
      if (
        !text ||
        !Number.isSafeInteger(index) ||
        !Number.isSafeInteger(length) ||
        index < 0 ||
        length < 0 ||
        index + length > text.length
      ) {
        throw new PluginError('invalid', 'Invalid selection');
      }
      selection.setGroup('note', [
        selection.create(TextSelection, {
          from: { blockId, index, length },
          to: null,
        }),
      ]);
    };
    binding.activeChanged.subscribe(() => {
      actions.selectionChanged.emit();
      this.refresh();
    });
    actions.redraw.subscribe(this.refresh);
  }

  private selected(editor: EditorHost) {
    const targets: Target[] = [];
    const add = (id: string) => {
      const at = this.target(editor, id);
      if (at && !targets.some(({ id }) => id === at.id)) {
        targets.push(at);
      }
    };
    for (const item of editor.std.selection.value) {
      if (item instanceof TextSelection) {
        add(item.blockId);
        if (item.to && item.to.blockId !== item.from.blockId) {
          targets.push(...this.intermediateBlocks(editor, item));
          add(item.to.blockId);
        }
      } else if (item instanceof BlockSelection || item.type === 'image') {
        add(item.blockId);
      } else if (item instanceof SurfaceSelection && !item.editing) {
        // Shapes and connectors are no blocks. ctx.canvas has their selection.
        item.elements.forEach(add);
      }
    }
    return targets;
  }

  // What is selected on a canvas, with the shapes and connectors.
  private selectedElements() {
    const selections = this.current()?.std.selection.value ?? [];
    return selections.flatMap(item =>
      item instanceof SurfaceSelection && !item.editing ? item.elements : []
    );
  }

  private intermediateBlocks(editor: EditorHost, selection: TextSelection) {
    const { range } = editor.std;
    const selected = range.textSelectionToRange(selection);
    if (!selected) {
      return [];
    }
    const targets: Target[] = [];
    const blocks = range.getSelectedBlockComponentsByRange(selected, {
      mode: 'flat',
    });
    for (const { blockId, model } of blocks) {
      if (
        blockId === selection.from.blockId ||
        blockId === selection.to?.blockId
      ) {
        continue;
      }
      const target = this.target(editor, blockId);
      if (target) {
        if (model.text) {
          target.offset = 0;
          target.length = model.text.length;
          target.selected = model.text.toString();
        }
        targets.push(target);
      }
    }
    return targets;
  }

  // A note in a pane or peek view. Previews and the notes embedded in another
  // note are drawn by editors too, but nobody works in them.
  private isNote(editor: EditorHost) {
    return (
      editor.isConnected &&
      this.surfaces.has(editor.std.container) &&
      this.isInWorkspace(editor)
    );
  }

  // Comments and chat use editors as input fields. Those have own documents.
  private isInWorkspace({ store }: EditorHost) {
    return (
      store.spaceDoc ===
      this.host.binding.workspace?.docCollection.docs.get(store.id)?.spaceDoc
    );
  }

  // The active note can be open twice. Outside both, such as in a panel, the
  // one that was used last counts.
  private current() {
    const { binding } = this.host;
    const matches = [...this.editors]
      .filter(e => e.store.id === binding.activeDocId && this.isNote(e))
      .reverse();
    const shown = binding.view?.()?.host;
    return (
      matches.find(e => e.contains(document.activeElement)) ??
      matches.find(e => e === this.lastFocused) ??
      matches.find(e => e === shown) ??
      matches.find(e => !e.store.readonly) ??
      matches[0]
    );
  }

  /** Another view is active now, maybe of the same note. */
  switched() {
    this.lastFocused = undefined;
    this.host.actions.selectionChanged.emit();
    this.refresh();
  }

  private writable(editor: EditorHost) {
    const { store } = editor;
    const { binding } = this.host;
    return (
      !store.readonly &&
      !!binding.workspace &&
      isWritable(binding, binding.workspace, store.id)
    );
  }

  // The editor that receives this key. Menus, dialogs and input fields keep
  // their keys, also fields inside a block.
  private receiver(event: KeyboardEvent) {
    const [inner] = event.composedPath();
    if (isField(inner) || (inner instanceof HTMLElement && isOwnText(inner))) {
      return;
    }
    const focused = document.activeElement;
    const nowhere = !focused || focused === document.body;
    const editor = [...this.editors].find(e =>
      nowhere ? e.std.event.active : focused.closest('editor-host') === e
    );
    if (
      !editor ||
      editor.closest('[inert],[aria-hidden="true"]') ||
      [...document.querySelectorAll('dialog:modal')].some(
        dialog => !dialog.contains(editor)
      )
    ) {
      return;
    }
    return editor;
  }

  /**
   * Run a command by its shortcut, unless the key belongs to something else.
   * An editor shortcut needs the caret or a selected block. None may act on
   * the active note while the user works in another one.
   */
  async press(
    event: KeyboardEvent,
    id: string,
    scope: 'editor' | 'app',
    execute: Execute
  ) {
    const editor = this.receiver(event);
    if (!editor || !this.isInWorkspace(editor)) {
      if (scope === 'app') {
        event.preventDefault();
        await this.launch(id, 'shortcut', execute);
      }
      return;
    }
    const { range } = editor.std;
    const caret = range.value?.startContainer;
    if (
      range.binding?.isComposing ||
      (caret && range.getClosestInlineEditor(caret)?.isComposing)
    ) {
      return;
    }
    event.preventDefault();
    this.syncShortcutSelection(editor);
    const targets = this.selected(editor);
    // This can be the first key in a pane. AFFiNE makes that pane the active
    // one, but only after the key has been handled.
    if (
      editor !== this.current() &&
      !(this.isNote(editor) && (await this.becomesCurrent(editor)))
    ) {
      notify(I18n['com.affine.plugins.action-unavailable']());
      return;
    }
    await this.run(id, targets, 'shortcut', execute);
  }

  private becomesCurrent(editor: EditorHost) {
    return new Promise<boolean>(resolve => {
      const finish = (found: boolean) => {
        clearTimeout(timer);
        subscription();
        resolve(found);
      };
      const timer = setTimeout(() => finish(false), activationTimeout);
      const subscription = this.host.binding.activeChanged.subscribe(() => {
        if (editor === this.current()) {
          finish(true);
        }
      });
    });
  }

  // A shortcut can arrive between a click and BlockSuite's throttled
  // selectionchange. Use the focused editor's current range in that case.
  private syncShortcutSelection(editor: EditorHost) {
    const { range, selection } = editor.std;
    const native = range.value;
    if (
      !native ||
      selection.value.some(s => s instanceof BlockSelection) ||
      range.getClosestBlock(native.startContainer)?.host !== editor ||
      range.getClosestBlock(native.endContainer)?.host !== editor
    ) {
      return;
    }
    const text = range.rangeToTextSelection(
      native,
      document.getSelection()?.direction === 'backward'
    );
    if (
      text &&
      // A cell of a table has text of its own, which is not the block's.
      editor.store.getBlock(text.blockId)?.model.text &&
      !selection.value.some(s => text.equals(s))
    ) {
      selection.setGroup('note', [text]);
    }
  }

  private target(editor: EditorHost, id?: string): Target | undefined {
    const ws = this.host.binding.current;
    if (!ws || !this.isNote(editor)) {
      return;
    }
    const selections = editor.std.selection.value;
    const text = selections.find(
      (s): s is TextSelection => s instanceof TextSelection
    );
    id ??=
      text?.blockId ??
      selections.find(s => s instanceof BlockSelection)?.blockId;
    if (!id) {
      return;
    }
    const model = editor.store.getBlock(id)?.model;
    if (
      !model ||
      ['affine:page', 'affine:note', 'affine:surface'].includes(model.flavour)
    ) {
      return;
    }
    const point =
      text?.from.blockId === id
        ? text.from
        : text?.to?.blockId === id
          ? text.to
          : null;
    const blocks = editor.store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
    const offset = point?.index ?? -1;
    const length = point?.length ?? 0;
    return {
      workspace: ws.id,
      doc: editor.store.id,
      id,
      offset,
      length,
      selected: point
        ? (model.text?.toString() ?? '').slice(offset, offset + length)
        : '',
      flavour: model.flavour,
      writable: this.writable(editor),
      revision: blockRevision(blocks, id),
    };
  }

  /** Whether the palette can offer this command for the current selection. */
  offers(id: string) {
    const { actions } = this.host;
    return !!actions.resolve(id, actions.read(), 'palette');
  }

  /** Run a command on the current selection. */
  launch(id: string, source: Source, execute?: Execute) {
    return this.run(id, this.host.actions.read(), source, execute);
  }

  /**
   * Run a command on targets that were read earlier, such as when a menu
   * opened. Nothing runs if the note, a block or its text changed since, or if
   * the handler would find another selection than the one it was started on.
   */
  async run(
    id: string,
    targets: Target[],
    source: Source | 'marker',
    execute: Execute = (...args) =>
      this.host.execute(id, ...args).catch(error => notify(errorText(error)))
  ) {
    const { actions, binding } = this.host;
    // Without a target, the command acts on the active note.
    const { workspace: startedIn, activeDocId: startedOn } = binding;
    const elements = this.selectedElements();
    // The handler gets a single block. Anything else, it reads by itself.
    const readsSelection =
      targets.length !== 1 ||
      (elements.length > 1 && elements.includes(targets[0].id));
    const isReselected = () =>
      readsSelection &&
      (this.selectedElements().join() !== elements.join() ||
        (targets.length !== 1 && !isSameSelection(actions.read(), targets)));
    const check = () => {
      const { workspace } = binding;
      const now = targets.map(at => ({
        ...at,
        writable:
          at.writable && !!workspace && isWritable(binding, workspace, at.doc),
      }));
      if (
        workspace !== startedIn ||
        binding.activeDocId !== startedOn ||
        now.some(at => at.doc !== startedOn || !isTargetValid(binding, at)) ||
        isReselected()
      ) {
        notify(I18n['com.affine.plugins.doc-changed']());
        return;
      }
      const found = actions.resolve(id, now, source);
      if (!found) {
        notify(I18n['com.affine.plugins.action-unavailable']());
      }
      return found;
    };
    if (!check()) {
      return;
    }
    // The first command of a plugin starts it, while others can edit the note.
    // If this fails, execute() reports it.
    await this.host.prepare(id).catch(() => {});
    const found = check();
    if (found) {
      await (found.at ? execute(found.at) : execute());
    }
  }

  // The toolbar stays open while others edit. Take the selection that the
  // user sees, unless its text is a different one.
  private runLive(id: string, editor: EditorHost, at: Target, source: Source) {
    const now = this.target(editor, at.id);
    const same = now?.selected === at.selected && now.length === at.length;
    return this.run(id, [now && same ? now : at], source);
  }

  setup(container: unknown) {
    const di = container as Container;
    this.surfaces.add(di);
    const key = {
      identifierName: 'AffineToolbarModuleIdentifier',
      variant: 'custom:affine:*',
    };
    const previous = di.getFactory(key);
    const groups = (['toolbar', 'more'] as const).map(surface => ({
      id: surface === 'toolbar' ? 'x.extensions' : 'b.extensions',
      placement: surface === 'toolbar' ? 2 : 4,
      generate: (context: Toolbar) => {
        const selection = context.host.std.selection.value;
        const multi =
          selection.some(s => s instanceof TextSelection && s.to) ||
          selection.filter(s => s instanceof BlockSelection).length > 1;
        const at =
          !multi && this.target(context.host, context.getCurrentModel()?.id);
        const items = at ? this.host.actions.forTarget(at, surface) : [];
        return {
          when: !!items.length,
          actions: items.map(item => ({
            id: `extension-${item.id.replaceAll('.', '-')}`,
            label: item.title,
            icon: icon(item.icon),
            tooltip: surface === 'toolbar' ? item.title : undefined,
            run: () => {
              if (at) {
                this.runLive(item.id, context.host, at, surface).catch(
                  console.error
                );
              }
            },
          })),
        };
      },
    }));
    di.addFactory(
      key,
      provider => {
        const base = previous?.(provider);
        return {
          ...base,
          config: {
            ...base?.config,
            actions: [...(base?.config.actions ?? []), ...groups],
          },
        };
      },
      { override: true }
    );
    di.addFactory(
      {
        identifierName: 'affine-slash-menu-widget-config',
        variant: 'extensions',
      },
      () => ({
        items: ({ std, model }: Slash) => {
          const at = this.target(std.host, model.id);
          if (!at?.writable) {
            return [];
          }
          return this.host.actions
            .forTarget(at, 'slash')
            .map((item, index) => ({
              name: item.title,
              icon: icon(item.icon),
              group: `8_Notes@${index}`,
              searchAlias: [item.id.split('.').at(-1), ...item.aliases],
              action: ({ std, model }: Slash) => {
                const after = this.target(std.host, model.id);
                if (after) {
                  this.run(item.id, [after], 'slash').catch(console.error);
                }
              },
            }));
        },
      })
    );
  }

  reveal(id: string) {
    const block = this.host.actions.anchor?.(id);
    if (!block) {
      return false;
    }
    block.scrollIntoView({ block: 'center' });
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      block.animate(
        [{ background: 'rgba(30,150,235,.22)' }, { background: 'transparent' }],
        1500
      );
    }
    return true;
  }

  mount(editor: EditorHost) {
    this.editors.add(editor);
    const clearDecorations = this.host.decorations.mount(editor);
    const readonly = editor.store.readonly$.subscribe(this.refresh);
    const selection = editor.std.selection.slots.changed.subscribe(() => {
      if (editor === this.current()) {
        this.host.actions.selectionChanged.emit();
      }
    });
    const focused = () => {
      if (this.lastFocused !== editor) {
        this.lastFocused = editor;
        if (editor === this.current()) {
          this.host.actions.selectionChanged.emit();
        }
      }
    };
    editor.addEventListener('focusin', focused);
    editor.addEventListener('pointerdown', focused);
    const observer = new MutationObserver(list => {
      if (
        list.some(mutation =>
          [...mutation.addedNodes, ...mutation.removedNodes].some(
            node =>
              node instanceof Element && node.matches('affine-edgeless-root')
          )
        ) ||
        (this.host.actions.markers.size &&
          list.some(mutation =>
            [...mutation.addedNodes, ...mutation.removedNodes].some(
              node =>
                node instanceof Element &&
                (node.matches('[data-block-id],.affine-block-component') ||
                  node.querySelector('[data-block-id]'))
            )
          ))
      ) {
        this.refresh();
      }
    });
    const stopObserving = this.host.binding.whileObserving(() => {
      observer.observe(editor, { childList: true, subtree: true });
      return () => observer.disconnect();
    });
    this.refresh();
    return () => {
      this.editors.delete(editor);
      if (this.lastFocused === editor) {
        this.lastFocused = undefined;
      }
      editor.removeEventListener('focusin', focused);
      editor.removeEventListener('pointerdown', focused);
      clearDecorations();
      readonly();
      selection.unsubscribe();
      stopObserving();
      this.refresh();
    };
  }

  refresh = () => {
    if (!this.frame) {
      this.frame = requestAnimationFrame(() => this.draw());
    }
  };

  private draw() {
    this.frame = 0;
    this.host.binding.viewChanged.emit();
    for (const editor of this.badges.keys()) {
      if (!this.editors.has(editor)) {
        this.drawMarkers(editor);
      }
    }
    for (const editor of this.editors) {
      this.drawMarkers(editor);
    }
  }

  private drawMarkers(editor: EditorHost) {
    const badges: Badges = this.badges.get(editor) ?? new Map();
    const live = new Set<string>();
    const positions = new Map<HTMLElement, number>();
    const { actions, binding } = this.host;
    const shown = this.editors.has(editor) && this.isNote(editor);
    for (const { workspace, docs, command } of shown ? actions.markers : []) {
      const ids = docs.get(editor.store.id);
      if (!ids || workspace !== binding.current?.id) {
        continue;
      }
      for (const id of ids) {
        const at = this.target(editor, id);
        if (!at || (!at.writable && command.editor?.write)) {
          continue;
        }
        const outer = editor.querySelector<HTMLElement>(
          `[data-block-id="${CSS.escape(id)}"] > .affine-block-component`
        );
        if (!outer) {
          continue;
        }
        const key = JSON.stringify([command.id, id]);
        live.add(key);
        const position = positions.get(outer) ?? 0;
        positions.set(outer, position + 1);
        const badge = badges.get(key) ?? this.badge(editor, command, id);
        badges.set(key, badge);
        badge.style.setProperty('--marker-index', String(position));
        if (badge.parentElement !== outer) {
          outer.append(badge);
        }
      }
    }
    for (const [key, badge] of badges) {
      if (!live.has(key)) {
        if (badge.parentElement && !positions.has(badge.parentElement)) {
          badge.parentElement.style.removeProperty('--affine-ext-marker-count');
        }
        badge.remove();
        badges.delete(key);
      }
    }
    for (const [outer, count] of positions) {
      outer.style.setProperty('--affine-ext-marker-count', String(count));
    }
    if (badges.size) {
      this.badges.set(editor, badges);
    } else {
      this.badges.delete(editor);
    }
  }

  private badge(editor: EditorHost, command: Command, id: string) {
    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'affine-ext-marker';
    badge.dataset.command = command.id;
    badge.title = command.editor?.title ?? command.title;
    badge.setAttribute('aria-label', badge.title);
    badge.contentEditable = 'false';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', command.icon ?? fallbackIcon);
    svg.append(path);
    badge.append(svg);
    badge.onpointerdown = event => {
      if (event.pointerType === 'mouse') {
        event.preventDefault();
      }
      event.stopPropagation();
    };
    badge.onclick = event => {
      event.stopPropagation();
      const at = this.target(editor, id);
      if (at) {
        // A marker belongs to the whole block, even if some of its text
        // happens to be selected.
        const whole = { ...at, offset: -1, length: 0, selected: '' };
        this.run(command.id, [whole], 'marker').catch(console.error);
      }
    };
    return badge;
  }
}
