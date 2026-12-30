import { I18n } from '@affine/i18n';
import { EdgelessLegacySlotIdentifier } from '@blocksuite/affine/blocks/surface';
import {
  BlockSelection,
  type EditorHost,
  SurfaceSelection,
  TextSelection,
} from '@blocksuite/affine/std';
import { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
import { Text } from '@blocksuite/affine/store';
import type * as Y from 'yjs';

import {
  fallbackIcon,
  moreMenu,
  refreshToolbar,
  rememberToolbar,
  slashItems,
  toolbarButtons,
} from './action-menus';
import type { Source } from './actions';
import { attachmentItems, invokeAttachment } from './attachment-actions';
import { setupCustomElements } from './canvas-custom-view';
import { canvasTools } from './canvas-native';
import { presentedFrame, trackPresentation } from './canvas-tool-state';
import { canvasToolExtensions } from './canvas-toolbar';
import { caretOf, composedCaret, placeAt } from './caret';
import { errorText } from './errors';
import type { Host } from './host';
import { cellFlavours, type Page } from './input-shared';
import { isField } from './keybindings';
import { BlockExtraViews, isExtraButton } from './native-block-extras-ui';
import { isLocked, rectsOf, selections, selectPlaces } from './selection';
import {
  blockRevision,
  isSameSelection,
  isTargetValid,
  isWritable,
  type Kind,
  type Target,
} from './targets';
import { notify } from './ui';

/** How long a pane may take to become the active one after its first key. */
const activationTimeout = 1000;

type Toolbar = Parameters<typeof rememberToolbar>[1] & {
  host: EditorHost;
  getCurrentModel(): { id: string } | null;
};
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
type Execute = (...args: unknown[]) => Promise<unknown>;
type Badges = Map<string, HTMLButtonElement>;

// The only place the stable actions API knows the pinned editor's DI variants.
// Query on menu open so toggling a stable action never remounts an editor.
export class EditorBridge {
  private readonly editors = new Set<EditorHost>();
  private readonly badges = new Map<EditorHost, Badges>();
  private readonly extras = new BlockExtraViews();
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
    binding.canvasTools = canvasTools;
    binding.editor = doc => {
      const current = this.current();
      return current?.store.spaceDoc === doc
        ? {
            store: current.store,
            Text,
            canvas: canvasTools,
            gfx: current.std.get(GfxControllerIdentifier),
          }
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
    actions.hasMore = ([at]) => {
      const elements = this.selectedElements();
      return elements.length > 1 && elements.includes(at?.id);
    };
    actions.select = places =>
      selectPlaces(
        this.current(),
        places,
        (editor, id) => this.target(editor, id),
        (editor, selection) => this.between(editor, selection)
      );
    actions.rects = places => {
      const editor = this.current();
      return (places ?? actions.read()).flatMap(at =>
        editor?.store.id === at.doc &&
        this.host.binding.current?.id === at.workspace
          ? rectsOf(editor, at)
          : []
      );
    };
    actions.presented.subscribe(() => {
      this.editors.forEach(editor => refreshToolbar(editor));
      if (actions.extras.groups.size) this.refresh();
    });
    host.input.connect(this.page());
    binding.activeChanged.subscribe(() => {
      actions.selectionChanged.emit();
      this.refresh();
    });
    actions.redraw.subscribe(this.refresh);
  }

  private selected(editor: EditorHost) {
    const targets: Target[] = [];
    const text = this.textSelection(editor);
    for (const { id, kind, selected } of selections(editor)) {
      if (text && kind === 'text' && id === text.to?.blockId) {
        targets.push(...this.between(editor, text));
      }
      const at = this.target(editor, id, kind);
      if (at && !targets.some(({ id }) => id === at.id)) {
        targets.push(selected === undefined ? at : { ...at, selected });
      }
    }
    return targets;
  }

  // The toolbar draws in an effect, which must not follow the selection too.
  private textSelection(editor: EditorHost) {
    return editor.std.selection.value.find(
      (item): item is TextSelection => item instanceof TextSelection
    );
  }

  // What is selected on a canvas, with the shapes and connectors.
  private selectedElements() {
    const selections = this.current()?.std.selection.value ?? [];
    return selections.flatMap(item =>
      item instanceof SurfaceSelection && !item.editing ? item.elements : []
    );
  }

  // The blocks from one end of a selection to the other, without these two.
  private between(editor: EditorHost, selection: TextSelection) {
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
          target.kind = 'text';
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
  private receiver(event: Event) {
    return this.receiverAt(event.composedPath()[0]);
  }

  private receiverAt(inner: EventTarget | null) {
    if (
      isField(inner) ||
      isExtraButton(inner) ||
      (inner instanceof HTMLElement && isOwnText(inner))
    ) {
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

  /** What `ctx.editor` needs from the editors. */
  private page(): Page {
    return {
      noteOf: event => {
        const editor = this.receiver(event);
        return editor && this.isNote(editor) ? editor : undefined;
      },
      noteUnder: ({ target }) => {
        const editor = [...this.editors].find(
          e => target instanceof Element && target.closest('editor-host') === e
        );
        return editor && this.isNote(editor) ? editor : undefined;
      },
      current: () => this.current(),
      hasFocus: editor => editor.contains(document.activeElement),
      canReturn: editor => {
        let inner = document.activeElement;
        while (inner?.shadowRoot?.activeElement) {
          inner = inner.shadowRoot.activeElement;
        }
        return (
          !inner ||
          inner === document.body ||
          (!(inner instanceof HTMLIFrameElement) &&
            this.receiverAt(inner) === editor)
        );
      },
      selected: editor => {
        this.syncShortcutSelection(editor);
        return this.selected(editor);
      },
      caret: (editor, composed) => {
        const caret =
          caretOf(editor) ?? (composed ? composedCaret(editor) : undefined);
        const at = caret && this.target(editor, caret.id);
        return (
          at && {
            ...caret,
            // The selection of the editor can lag behind the caret.
            at: {
              ...at,
              kind: 'text',
              offset: caret.offset,
              length: 0,
              selected: '',
            },
          }
        );
      },
      under: (editor, x, y) => {
        const place = placeAt(editor, x, y);
        const at = place && this.target(editor, place.id);
        if (!at) {
          return;
        }
        const cell = cellFlavours.includes(at.flavour);
        const whole = { ...at, offset: -1, length: 0, selected: '' };
        return place.offset === undefined
          ? { ...whole, kind: cell ? 'cell' : 'block' }
          : { ...whole, kind: 'text', offset: place.offset };
      },
      select: (editor, places) =>
        selectPlaces(
          editor,
          places,
          (editor, id) => this.target(editor, id),
          (editor, selection) => this.between(editor, selection)
        ),
      rects: rectsOf,
    };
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
    // One press runs one command. BlockSuite and the app listen above the page,
    // where the pane has already seen that it is used.
    document.documentElement.addEventListener(
      'keydown',
      key => key === event && key.stopPropagation(),
      { once: true }
    );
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
      !range.binding?.isShown ||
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

  private target(
    editor: EditorHost,
    id: string,
    kind: Kind = 'block'
  ): Target | undefined {
    const ws = this.host.binding.current;
    if (!ws || !this.isNote(editor)) {
      return;
    }
    const model = editor.store.getBlock(id)?.model;
    if (
      !model ||
      ['affine:page', 'affine:note', 'affine:surface'].includes(model.flavour)
    ) {
      return;
    }
    const text = this.textSelection(editor);
    const point = [text?.from, text?.to].find(part => part?.blockId === id);
    const blocks = editor.store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
    const offset = point?.index ?? -1;
    const length = point?.length ?? 0;
    return {
      kind: point ? 'text' : kind,
      workspace: ws.id,
      doc: editor.store.id,
      id,
      offset,
      length,
      selected: point
        ? (model.text?.toString() ?? '').slice(offset, offset + length)
        : '',
      flavour: model.flavour,
      writable: this.writable(editor) && !isLocked(editor, id),
      revision: blockRevision(blocks, id),
    };
  }

  /** What the palette shows for the current selection, if anything. */
  offer(id: string) {
    const { actions } = this.host;
    return actions.resolve(id, actions.read(), 'palette');
  }

  /** Run a command on the current selection. */
  launch(id: string, source: Source, execute?: Execute) {
    return this.run(id, this.host.actions.read(), source, execute);
  }

  /**
   * Run a command on targets that were read earlier, such as when a menu
   * opened. Nothing runs if the note, a block or its text changed since, or if
   * the handler would find another selection than the one it was started on.
   * `choice` is an entry that the presenter added below the command.
   */
  async run(
    id: string,
    targets: Target[],
    source: Source | 'marker',
    execute: Execute = (...args) =>
      this.host.execute(id, ...args).catch(error => notify(errorText(error))),
    choice?: string
  ) {
    const { actions, binding } = this.host;
    // Without a target, the command acts on the active note.
    const { workspace: startedIn, activeDocId: startedOn } = binding;
    const elements = this.selectedElements();
    const hasMore = actions.hasMore(targets);
    // The handler gets a single block, or all if it can take several. Anything
    // else, it reads by itself.
    const readsSelection =
      !(targets.length && actions.isMultiple(id)) &&
      (targets.length !== 1 || hasMore);
    const isReselected = () =>
      readsSelection &&
      (this.selectedElements().join() !== elements.join() ||
        (targets.length !== 1 && !isSameSelection(actions.read(), targets)));
    const check = () => {
      const { workspace } = binding;
      const editor = this.current();
      const now = targets.map(at => ({
        ...at,
        writable:
          at.writable &&
          !!workspace &&
          isWritable(binding, workspace, at.doc) &&
          !(editor && isLocked(editor, at.id)),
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
      const picked = found?.item?.items?.find(item => item.id === choice);
      if (
        !found ||
        found.item?.disabled ||
        picked?.disabled ||
        (choice !== undefined && !picked)
      ) {
        notify(I18n['com.affine.plugins.action-unavailable']());
        return;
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
      await (choice === undefined
        ? execute(...found.args)
        : execute(...found.args, choice));
      // What it changed can be what a toggle shows.
      actions.presented.emit();
    }
  }

  // The toolbar stays open while others edit. Take the selection that the
  // user sees, unless its text is a different one.
  private runLive(
    id: string,
    editor: EditorHost,
    targets: Target[],
    source: Source,
    choice?: string
  ) {
    const live = targets.map(at => {
      const now = this.target(editor, at.id, at.kind);
      // The text of a cell is not known from its block.
      const same =
        at.kind === 'cell' ||
        (now?.selected === at.selected && now.length === at.length);
      return now && same ? { ...now, selected: at.selected } : at;
    });
    return this.run(id, live, source, undefined, choice);
  }

  // What the toolbar is about: the selection, or else a block under the
  // pointer or a link in the text.
  private toolbarTargets(context: Toolbar) {
    const editor = context.host;
    const selected = selections(editor);
    const id = context.getCurrentModel()?.id;
    if (id === undefined || selected.some(item => item.id === id)) {
      return {
        targets: this.selected(editor),
        several: selected.length > 1,
      };
    }
    const at = this.target(editor, id);
    return { targets: at ? [at] : [], several: false };
  }

  setup(container: unknown, isEdgeless = false) {
    const di = container as Container;
    if (isEdgeless) {
      const native = container as Parameters<typeof setupCustomElements>[0];
      setupCustomElements(native);
      canvasToolExtensions(this.host.binding.tools).forEach(extension =>
        extension.setup(native)
      );
    }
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
        const editor = context.host;
        rememberToolbar(editor, context);
        const { targets, several } = this.toolbarTargets(context);
        const items = this.host.actions.forTargets(targets, surface, several);
        const model = context.getCurrentModel();
        const id = model?.id ?? targets[0]?.id;
        const media =
          surface === 'more' && !several && id
            ? attachmentItems(
                this.host,
                editor.store.id,
                id,
                editor.store.spaceDoc
              )
            : [];
        for (const { id, title } of media)
          items.push({ id, title, aliases: [], group: 'attachments' });
        const run = (id: string, choice?: string) => {
          const item = media.find(item => item.id === id);
          if (item) return invokeAttachment(item);
          this.runLive(id, editor, targets, surface, choice).catch(
            console.error
          );
        };
        return {
          when: !!items.length,
          content:
            surface === 'toolbar'
              ? toolbarButtons(items, context, run)
              : moreMenu(items, run),
        };
      },
    }));
    if (isEdgeless) {
      const surfaceKey = { ...key, variant: 'custom:affine:surface:*' };
      const surfaceBase = di.getFactory(surfaceKey);
      const canvasGroups = (['selection', 'frame', 'export'] as const).map(
        place => ({
          id: 'x.extension-' + place,
          placement: 2,
          generate: (context: Toolbar) => {
            rememberToolbar(context.host, context);
            const { items, run } = this.host.actions.board.menu(
              context.host,
              place
            );
            if (!items.length) return { when: false };
            const title =
              place === 'selection'
                ? I18n['com.affine.plugins.board-actions']()
                : place === 'frame'
                  ? I18n['com.affine.plugins.board-frame']()
                  : I18n['com.affine.plugins.board-export']();
            const icon =
              place === 'export'
                ? 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5'
                : place === 'frame'
                  ? 'M3 7h18M3 17h18M7 3v18M17 3v18'
                  : fallbackIcon;
            return {
              when: true,
              content: toolbarButtons(
                [
                  {
                    id: 'canvas-' + place,
                    title,
                    icon,
                    aliases: [],
                    items,
                  },
                ],
                context,
                (_id, choice) => {
                  if (choice)
                    run(choice).catch(error => notify(errorText(error)));
                }
              ),
            };
          },
        })
      );
      di.addFactory(
        surfaceKey,
        provider => {
          const base = surfaceBase?.(provider);
          return {
            ...base,
            config: {
              ...base?.config,
              actions: [...(base?.config.actions ?? []), ...canvasGroups],
            },
          };
        },
        { override: true }
      );
    }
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
          const items = this.host.actions.forTargets([at], 'slash');
          return slashItems(items, (id, choice) => {
            // Without the text that opened the menu.
            const after = this.target(std.host, model.id);
            if (after) {
              this.run(id, [after], 'slash', undefined, choice).catch(
                console.error
              );
            }
          });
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
    const detachInstance = this.host.instances.mount(editor);
    const frame = editor.std
      .getOptional?.(EdgelessLegacySlotIdentifier)
      ?.navigatorFrameChanged.subscribe(current =>
        presentedFrame(editor, current?.id)
      );
    const gfx = frame && editor.std.getOptional?.(GfxControllerIdentifier);
    const stopFrame = gfx?.tool ? trackPresentation(editor, gfx) : undefined;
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
        ((this.host.actions.markers.size ||
          this.host.actions.extras.groups.size) &&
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
      frame?.unsubscribe();
      if (stopFrame) stopFrame();
      else if (frame) presentedFrame(editor);
      detachInstance?.();
      if (this.lastFocused === editor) {
        this.lastFocused = undefined;
      }
      editor.removeEventListener('focusin', focused);
      editor.removeEventListener('pointerdown', focused);
      clearDecorations();
      this.extras.clear(editor);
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
    const { groups } = this.host.actions.extras;
    for (const editor of this.editors) {
      this.drawMarkers(editor);
      if (groups.size && this.isNote(editor)) {
        this.extras.draw(
          {
            editor,
            current: () =>
              this.editors.has(editor) && this.current() === editor,
            target: id => this.target(editor, id),
          },
          groups
        );
      } else {
        this.extras.clear(editor);
      }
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
        const whole: Target = {
          ...at,
          kind: 'block',
          offset: -1,
          length: 0,
          selected: '',
        };
        this.run(command.id, [whole], 'marker').catch(console.error);
      }
    };
    return badge;
  }
}
