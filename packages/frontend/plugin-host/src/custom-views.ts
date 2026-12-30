import { I18n } from '@affine/i18n';
import type { NoteBlockModel } from '@blocksuite/affine/model';
import type {
  BlockComponent,
  UIEventStateContext,
} from '@blocksuite/affine/std';
import type { InlineSpecs } from '@blocksuite/affine/std/inline';
import type { BaseTextAttributes, BlockModel } from '@blocksuite/affine/store';
import type * as Y from 'yjs';
import { z } from 'zod';

import { blockInNote, forCanvas } from './canvas-custom';
import {
  type BlockSpec,
  type Definition,
  framesOf,
  inlineFields,
  type InlineSpec,
  readProperties,
} from './contributions';
import { PluginError } from './errors';
import { Frame, lineAround, type Part } from './frame';
import { type MountContent, MountPoint } from './mount';
import type { modules } from './shared';
import {
  separateInput,
  separateSelection,
  watchEditor,
} from './view-selection';

type Modules = typeof modules;
type Content = MountContent & {
  /** The text to show if there is no view. */
  fallback: string;
  /** Offer to mount a view again that failed. */
  canRetry?: boolean;
};

type TokenPlace = {
  editor: RenderedInline['editor'];
  start: number;
  token: string;
};

/** What uses a click itself, so that it does not select the block around it. */
const controls =
  'a, button, input, select, textarea, label, summary, audio, video, iframe, [tabindex], [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="slider"]';

/**
 * A control of a custom block keeps its keys. The editor would delete the block
 * or the note around it instead. Shortcuts stay with the editor, and so does
 * Escape, which leaves the view. Blocks that the editor draws inside a frame are
 * its own.
 */
function keepControls(view: HTMLElement) {
  const ofControl = (event: Event) => {
    const canvas = view.closest<
      Element & { gfx?: { selection: { editing: boolean } } }
    >('affine-edgeless-root');
    // On a canvas, the keys are the canvas's until the user goes into a block.
    if (
      view.closest('[data-block-id]')?.localName !== 'affine-ext-block' ||
      canvas?.gfx?.selection.editing === false
    ) {
      return false;
    }
    const path = event.composedPath();
    const inside = path
      .slice(0, path.indexOf(view))
      .filter(node => node instanceof Element);
    return (
      !inside.some(element => element.matches('[data-block-id]')) &&
      inside.some(element => element.matches(controls))
    );
  };
  // Inside an open canvas note, a click on the blank background of a
  // non-editable block can schedule a browser caret in the adjacent line.
  // That caret can replace the selected block even after removeAllRanges().
  // Leave native text selection, dragging, links and form controls alone.
  view.addEventListener('mousedown', event => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey ||
      !view.closest('affine-edgeless-root') ||
      view.closest('[data-block-id]')?.localName !== 'affine-ext-block' ||
      ofControl(event)
    )
      return;
    const target = event.composedPath()[0];
    if (
      !(target instanceof HTMLElement) ||
      !view.contains(target) ||
      target.draggable ||
      target.closest('[draggable="true"]') ||
      [...target.childNodes].some(
        n => n.nodeType === Node.TEXT_NODE && n.textContent?.trim()
      )
    )
      return;
    if (
      !view.closest<Element & { gfx?: { selection: { editing: boolean } } }>(
        'affine-edgeless-root'
      )?.gfx?.selection.editing
    )
      return;
    // Simulate only the part of a plain click which dismisses the previous
    // selection. Otherwise select() would preserve it as a new text drag.
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed) {
      if (!view.closest('editor-host')?.contains(selection.anchorNode)) return;
      selection.removeAllRanges();
    }
    event.preventDefault();
  });
  view.addEventListener('keydown', event => {
    const shortcut =
      (event.ctrlKey || event.metaKey) &&
      !['Backspace', 'Delete', 'Enter'].includes(event.key);
    if (!shortcut && event.key !== 'Escape' && ofControl(event)) {
      event.stopPropagation();
    }
  });
}

// Two permanent host elements serve all plugins. Never keep a plugin class in
// the browser's permanent custom-element registry.
const definitions = new Map<string, Definition<BlockSpec>>();
/** The plugin that has registered a block and is running. */
export const definitionOf = (flavour: string) => definitions.get(flavour);

export function defineViews(shared: Modules) {
  if (!customElements.get('affine-ext-mount')) {
    customElements.define(
      'affine-ext-mount',
      class extends HTMLElement {
        private value?: Content;
        /** Where the token of this view is, if it stands for one. */
        place?: TokenPlace;
        private readonly range = () => {
          const { place } = this;
          if (!this.isConnected || !place) {
            return undefined;
          }
          const { editor, start, token } = place;
          const text = editor.yText.toString();
          // The editor renders a moment after the text changed.
          return text.startsWith(token, start)
            ? { start, length: token.length }
            : undefined;
        };
        private readonly point = new MountPoint({
          name: 'Custom view',
          open: () => {
            const container = document.createElement('span');
            container.style.display = 'contents';
            this.replaceChildren(container);
            return container;
          },
          close: error => {
            this.textContent = this.value?.fallback ?? '';
            if (error !== undefined && this.value?.canRetry) {
              const retry = document.createElement('button');
              retry.type = 'button';
              retry.className = 'affine-ext-retry';
              retry.textContent = I18n['Retry']();
              retry.onclick = () => this.point.retry();
              this.append(retry);
            }
          },
          run: ({ lifetime }, call) => lifetime.timed('view', call)(),
        });

        constructor() {
          super();
          separateInput(this);
          keepControls(this);
        }

        set content(content: Content | undefined) {
          if (!content) {
            this.value = undefined;
            this.point.dispose();
            return;
          }
          const next = this.place
            ? { ...content, live: { range: this.range } }
            : content;
          this.value = next;
          if (this.isConnected) {
            this.point.show(next);
          }
        }

        connectedCallback() {
          watchEditor(this);
          if (this.value) {
            this.point.show(this.value);
          }
        }

        disconnectedCallback() {
          this.point.dispose();
        }
      }
    );
    separateSelection('affine-ext-mount');
  }
  if (customElements.get('affine-ext-block')) {
    return;
  }
  const { BlockComponent, BlockSelection, SurfaceSelection, TextSelection } =
    shared['@blocksuite/affine/std'];
  const { html, render } = shared.lit;
  customElements.define(
    'affine-ext-block',
    class extends BlockComponent<BlockModel<Record<string, unknown>>> {
      /** The last stored fields that could not be read, to report them once. */
      private unreadable?: string;

      /** The view, if it shows a part of the line around the block. */
      private frame?: Frame;
      private readonly show = (part: Part, el: HTMLElement) => {
        if (!this.model.schema.model.frames?.includes(part)) {
          throw new PluginError(
            'invalid',
            `Set ${part === 'text' ? 'editableText' : 'children'} in registerBlock to show this`
          );
        }
        return this.frame?.show(part, el) ?? { dispose() {} };
      };
      private readonly slots = {
        renderText: (el: HTMLElement) => this.show('text', el),
        renderChildren: (el: HTMLElement) => this.show('children', el),
      };

      /** The note, if the block makes up a whole element of the canvas. */
      private canvasNote?: NoteBlockModel;
      /** What the user selects on the canvas is the note. */
      private canvasSelected = false;

      private updateCanvas(definition?: Definition<BlockSpec>) {
        const spec = definition?.spec;
        const line = this.store.getParent(this.model);
        const note = line && this.store.getParent(line);
        const blocks = this.store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
        const isElement =
          forCanvas(spec) &&
          !!note &&
          !!this.closest('affine-edgeless-note') &&
          blockInNote(blocks, note.id)?.id === this.model.id;
        this.leaveCanvas();
        this.toggleAttribute('data-ext-canvas', isElement);
        if (isElement) {
          this.canvasNote = note as NoteBlockModel;
          this.canvasNote.connectable = spec.canvas.connectable !== false;
          // Without the plugin, a note can be set to follow its text. The view
          // has no height of its own, and the note would shrink for everybody.
          const { xywh, props } = this.canvasNote;
          const height = JSON.parse(xywh)[3] / (props.edgeless.scale ?? 1);
          this.closest<HTMLElement>(
            '[data-testid="edgeless-note-container"]'
          )?.style.setProperty('--ext-canvas-height', `${height}px`);
        }
      }

      private leaveCanvas() {
        if (this.canvasNote) {
          this.canvasNote.connectable = true;
          this.canvasNote = undefined;
        }
      }

      override connectedCallback() {
        super.connectedCallback();
        const parent = this.store.getParent(this.model.id);
        const note = parent && this.store.getParent(parent);
        if (note && definitions.get(this.model.flavour)?.spec.canvas) {
          this.disposables.add(
            note.propsUpdated.subscribe(() => this.requestUpdate())
          );
          const list = note.yBlock.get('sys:children');
          const update = () => this.requestUpdate();
          list.observe(update);
          this.disposables.add(() => list.unobserve(update));
          const select = () => {
            const note = this.canvasNote?.id;
            const selected =
              !!note &&
              this.selection
                .filter(SurfaceSelection)
                .some(({ elements }) => elements.includes(note));
            if (selected !== this.canvasSelected) {
              this.canvasSelected = selected;
              this.requestUpdate();
            }
          };
          this.disposables.add(this.selection.slots.changed.subscribe(select));
        }
        if (parent) {
          const update = () => this.requestUpdate();
          this.disposables.add(parent.propsUpdated.subscribe(update));
          const content = parent.text?.yText;
          content?.observe(update);
          this.disposables.add(() => content?.unobserve(update));
          // In a frame, the view belongs to the line.
          const { event } = this.std;
          this.disposables.add(
            event.add('click', ctx => this.clickFrame(ctx), {
              blockId: parent.id,
            })
          );
          this.disposables.add(
            event.bindHotkey(
              {
                Backspace: ctx => this.unframe(ctx, parent),
                Enter: ctx => this.enter(ctx, parent),
              },
              { blockId: parent.id }
            )
          );
        }
        this.handleEvent('click', ctx =>
          this.select(ctx.get('defaultState').event)
        );
        // The paragraph around the block is hidden, so what selects it, such as
        // the drag handle, selects the block for the user.
        this.disposables.add(
          this.selection.slots.changed.subscribe(() => {
            const anchor = this.store.getAnchor(this.model);
            if (
              anchor !== this.model &&
              this.selection
                .filter(BlockSelection)
                .some(({ blockId }) => blockId === anchor.id)
            ) {
              const own = this.selection.create(BlockSelection, {
                blockId: this.model.id,
              });
              this.selection.update(selections => [
                ...selections.filter(
                  item =>
                    !item.is(BlockSelection) ||
                    ![anchor.id, own.blockId].includes(item.blockId)
                ),
                own,
              ]);
            }
          })
        );
      }

      override disconnectedCallback() {
        super.disconnectedCallback();
        // It comes back at once if it only moves, as with its line's children.
        queueMicrotask(() => {
          if (!this.isConnected) {
            this.leaveFrame();
            this.leaveCanvas();
          }
        });
      }

      private leaveFrame() {
        this.frame?.dispose();
        this.frame = undefined;
      }

      /** Its own place in the note is empty then. */
      override getBoundingClientRect() {
        return (
          this.frame?.element.getBoundingClientRect() ??
          super.getBoundingClientRect()
        );
      }

      private clickFrame(ctx: UIEventStateContext) {
        const { event } = ctx.get('defaultState');
        const { frame } = this;
        const target = event.composedPath()[0];
        return (
          target instanceof Node &&
          frame?.element.contains(target) &&
          !frame.slotAround(target) &&
          this.select(event, frame.element)
        );
      }

      /** Where the caret is in the text that the block is a frame for. */
      private caretIn(line: BlockModel) {
        const selection = this.selection.find(TextSelection);
        const isHere =
          this.frame &&
          this.model.isFrame &&
          !this.store.readonly &&
          selection?.isInSameBlock() &&
          selection.blockId === line.id;
        const range = isHere
          ? this.std.range.queryInlineEditorByPath(line.id)?.getInlineRange()
          : undefined;
        return range?.length ? undefined : range?.index;
      }

      /** At the start of the text, first take away the frame. */
      private unframe(ctx: UIEventStateContext, line: BlockModel) {
        if (this.caretIn(line) !== 0) {
          return false;
        }
        ctx.get('defaultState').event.preventDefault();
        this.store.captureSync();
        this.store.deleteBlock(this.model, { keepMirror: true });
        this.focusLine(line.id);
        return true;
      }

      /** The text after the caret becomes the first line in the block. */
      private enter(ctx: UIEventStateContext, line: BlockModel) {
        const index = this.caretIn(line);
        const event = ctx.get('defaultState').event as KeyboardEvent;
        const { frames } = this.model.schema.model;
        if (
          index === undefined ||
          !frames?.includes('children') ||
          event.isComposing
        ) {
          return false;
        }
        event.preventDefault();
        this.store.captureSync();
        const { text } = line;
        const rest =
          text && index < text.length ? { text: text.split(index) } : {};
        this.addLine(line, 0, rest);
        return true;
      }

      private addLine(line: BlockModel, index?: number, props = {}) {
        this.focusLine(
          this.store.addBlock('affine:paragraph', props, line, index)
        );
      }

      private focusLine(blockId: string) {
        const caret = this.selection.create(TextSelection, {
          from: { blockId, index: 0, length: 0 },
          to: null,
        });
        const focus = async () => {
          await this.std.host.updateComplete;
          await this.std.view.getBlock(blockId)?.updateComplete;
          this.std.selection.setGroup('note', [caret]);
          // The text may have moved, and the browser forgot the caret.
          this.std.range.syncTextSelectionToRange(caret);
        };
        focus().catch(console.error);
      }

      private select(event: Event, view: Element = this) {
        // On the canvas, the user selects the note.
        if (this.canvasNote) {
          return;
        }
        const path = event.composedPath();
        const inside = path.slice(0, path.indexOf(view));
        if (
          event.defaultPrevented ||
          inside.some(el => el instanceof Element && el.matches(controls)) ||
          // The user selected text in the view.
          document.getSelection()?.isCollapsed === false
        ) {
          return;
        }
        this.selection.setGroup('note', [
          this.selection.create(BlockSelection, { blockId: this.model.id }),
        ]);
        // The browser put its caret in a line nearby and can report that later,
        // for a tap on a canvas, say. The editor would then follow the caret.
        document.getSelection()?.removeAllRanges();
        return true;
      }

      override renderBlock() {
        const { id, flavour } = this.model;
        const definition = definitions.get(flavour);
        const mirror = definition && this.store.getMirror(id);
        const line = mirror && lineAround(this);
        const isFramed = !!line && !!framesOf(definition.spec);
        this.toggleAttribute('data-ext-mirror', !!mirror && !isFramed);
        this.toggleAttribute('data-ext-framed', isFramed);
        this.updateCanvas(definition);
        if (!isFramed) {
          this.leaveFrame();
          return this.renderCard(definition, this);
        }
        const { lifetime } = definition;
        if (this.frame?.line !== line) {
          this.leaveFrame();
          this.frame = new Frame(line, error =>
            lifetime.report('Custom block slots', error)
          );
        }
        const { frame } = this;
        // The text of the line is only a fallback if the view does not show it.
        frame?.element.toggleAttribute(
          'data-ext-fallback',
          !definition.spec.editableText
        );
        frame?.element.toggleAttribute('data-ext-canvas', !!this.canvasNote);
        if (frame) {
          const content = this.renderCard(definition, frame.element);
          render(content, frame.element, { host: this });
          frame.settle();
        }
        return null;
      }

      private renderCard(
        definition: Definition<BlockSpec> | undefined,
        element: HTMLElement
      ) {
        const isFrame = this.model.isFrame;
        const line = isFrame && this.store.getMirror(this.model);
        const own = line ? line.text : this.model.props.text;
        const text = String(own ?? '');
        if (!definition) {
          return text;
        }
        const { lifetime, spec } = definition;
        const selected = this.canvasNote
          ? this.canvasSelected
          : this.selected$.value;
        element.role = 'group';
        // The user can read an editable text in there.
        element.ariaLabel = isFrame ? (spec.label ?? null) : text;
        if (spec.label && !isFrame) {
          element.ariaRoleDescription = spec.label;
        }
        // Block selection does not move the focus.
        element.ariaCurrent = selected ? 'true' : null;
        let content: unknown = text;
        try {
          content = this.renderView(definition, text, selected);
          this.unreadable = undefined;
        } catch (error) {
          const stored = JSON.stringify(this.model.yBlock);
          if (this.unreadable !== stored) {
            this.unreadable = stored;
            lifetime.report('Custom block properties', error);
          }
        }
        // The same structure as CaptionedBlockComponent, for markers, the
        // selected look and a place for the caret.
        return html`<div
          class="affine-block-component"
          style="position:relative"
        >
          ${content}${this.renderAdd(definition)}
          <affine-block-selection
            .selected=${selected}
          ></affine-block-selection>
          ${
            this.store.readonly || this.frame || this.canvasNote
              ? null
              : html`<block-zero-width .block=${this}></block-zero-width>`
          }
        </div>`;
      }

      /** A block that could show lines and has none needs a way to add one. */
      private renderAdd({ spec }: Definition<BlockSpec>) {
        const line = this.frame && this.store.getMirror(this.model);
        if (
          !line ||
          !spec.children ||
          this.store.readonly ||
          line.children.some(child => child !== this.model && !child.isUnknown)
        ) {
          return null;
        }
        const add = () => {
          this.store.captureSync();
          this.addLine(line);
        };
        const title = I18n['com.affine.plugins.block-add-line']();
        return html`<button
          type="button"
          class="affine-ext-add"
          aria-label=${title}
          title=${title}
          @click=${add}
        >
          +
        </button>`;
      }

      private renderView(
        { lifetime, spec }: Definition<BlockSpec>,
        text: string,
        selected: boolean
      ) {
        const { id, flavour } = this.model;
        const props = readProperties(spec, field => this.model.props[field]);
        const { frame } = this;
        const { isFrame } = this.model;
        const content: Content = {
          lifetime,
          mount: spec.mount,
          // The line itself is shown if there is no view for it.
          fallback: isFrame ? '' : text,
          canRetry: true,
          // Typing must not start over a view around the text.
          state: {
            selected,
            ...(spec.canvas && { onCanvas: !!this.canvasNote }),
            ...(isFrame && { text }),
          },
          live: this.slots,
          props: {
            id,
            flavour,
            docId: this.store.id,
            readonly: this.store.readonly,
            ...(!isFrame && { text }),
            props,
          },
        };
        // The frame itself decides what the user can edit.
        if (frame) {
          return html`<affine-ext-mount
            .content=${content}
          ></affine-ext-mount>`;
        }
        return html`<affine-ext-mount
          contenteditable="false"
          data-range-sync-exclude="true"
          .content=${content}
        ></affine-ext-mount>`;
      }
    }
  );
}

export function blockView(shared: Modules, definition: Definition<BlockSpec>) {
  const { spec, lifetime } = definition;
  const { literal } = shared['lit/static-html.js'];
  defineViews(shared);
  if (definitions.get(spec.flavour) !== definition) {
    definitions.set(spec.flavour, definition);
    lifetime.add(() => {
      if (definitions.get(spec.flavour) === definition) {
        definitions.delete(spec.flavour);
      }
    }, 'host:extension');
  }
  return shared['@blocksuite/affine/std'].BlockViewExtension(
    spec.flavour,
    literal`affine-ext-block`
  );
}

type Attributes = BaseTextAttributes & Record<string, string | undefined>;
type RenderedInline = Parameters<InlineSpecs<Attributes>['renderer']>[0];

/** The names of the tokens in use. Their text cannot hold the caret. */
const tokenNames = new Set<string>();
const isToken = ({ attributes }: { attributes?: Attributes }) =>
  !!attributes && Object.keys(attributes).some(key => tokenNames.has(key));

/** Whether the caret has a place in the text at one side of an inline run. */
function hasTextBeside(
  { editor, startOffset, endOffset }: RenderedInline,
  side: 'before' | 'after'
) {
  const index = side === 'before' ? startOffset - 1 : endOffset;
  const character = editor.yText.toString()[index];
  // This finds the run that ends after the index.
  const delta = editor.getDeltaByRangeIndex(index + 1);
  return (
    !!character &&
    character !== '\n' &&
    !!delta &&
    !isToken(delta) &&
    !editor.isEmbed(delta)
  );
}

/** The block whose own text a run belongs to, and not a title or a table cell. */
function blockAround({ editor }: RenderedInline) {
  const block =
    editor.rootElement?.closest<BlockComponent>('[data-block-id]')?.model;
  return block?.text?.yText === editor.yText ? block : undefined;
}

export function inlineSpec(
  shared: Modules,
  { spec, lifetime }: Definition<InlineSpec>
) {
  const { html } = shared.lit;
  const { InlineSpecExtension } = shared['@blocksuite/affine/std/inline'];
  const fields = inlineFields(spec);
  const schema = z.object(
    Object.fromEntries(
      fields.map(key => [
        key,
        z.string().optional().nullable().catch(undefined),
      ])
    )
  );
  const name = spec.name;
  if ('mark' in spec) {
    return InlineSpecExtension<Attributes>({
      name,
      schema,
      wrapper: true,
      match: delta => !lifetime.disposed && !!delta.attributes?.[name],
      renderer: ({ children }) =>
        html`<mark class=${spec.mark}>${children}</mark>`,
    });
  }
  tokenNames.add(name);
  lifetime.add(() => tokenNames.delete(name), 'host:extension');
  const tokenFor = (value: string) => spec.prefix + value + spec.suffix;
  return InlineSpecExtension<Attributes>({
    name,
    schema,
    match: delta => {
      const value = delta.attributes?.[name];
      return (
        !lifetime.disposed &&
        typeof value === 'string' &&
        !!value &&
        delta.insert.includes(tokenFor(value))
      );
    },
    renderer: run => {
      const { delta, editor } = run;
      const values = Object.fromEntries(
        fields.map(key => {
          const value = delta.attributes?.[key];
          return [key, typeof value === 'string' ? value : ''];
        })
      );
      const token = tokenFor(values[name]);
      const block = blockAround(run);
      const content: Content = {
        lifetime,
        mount: spec.mount,
        props: {
          // Early plugins read the fields from here.
          ...values,
          fields: values,
          docId: block?.store.id,
          blockId: block?.id,
          readonly: editor.isReadonly,
        },
        fallback: token,
      };
      const parts = delta.insert.split(token);
      let start = run.startOffset - token.length;
      // The hidden v-text preserves UTF-16 offsets. Adjacent text can inherit
      // the same mark, and Yjs can coalesce identical tokens into a single run.
      // An empty v-text is a place for the caret. Beside text, it would be a
      // second one at the same spot.
      return html`${parts.map((insert, index) => {
        start += token.length;
        const place = { editor, start, token };
        start += insert.length;
        const isFirst = index === 0;
        const isLast = index === parts.length - 1;
        const isCovered =
          (isFirst && hasTextBeside(run, 'before')) ||
          (isLast && hasTextBeside(run, 'after'));
        return html`${
          index
            ? html`<span contenteditable="false" data-v-token
                ><affine-ext-mount
                  data-range-sync-exclude="true"
                  .place=${{ ...place, start: place.start - token.length }}
                  .content=${content}
                ></affine-ext-mount
                ><v-text hidden .str=${token}></v-text
              ></span>`
            : null
        }${
          insert
            ? html`<affine-text .delta=${{ ...delta, insert }}></affine-text>`
            : isCovered
              ? null
              : html`<v-text></v-text>`
        }`;
      })}`;
    },
  });
}

export function inlineView(
  shared: Modules,
  definition: Definition<InlineSpec>
) {
  defineViews(shared);
  const { LifeCycleWatcher } = shared['@blocksuite/affine/std'];
  const { InlineManagerExtension } = shared['@blocksuite/affine/std/inline'];
  const manager = InlineManagerExtension<Attributes>({
    id: 'DefaultInlineManager',
    specs: [],
  }).identifier;
  const extension = inlineSpec(shared, definition);
  class InlineContribution extends LifeCycleWatcher {
    static override key = `affine-ext-inline:${definition.spec.name}`;

    override created() {
      const instance = this.std.getOptional(manager);
      if (instance) {
        instance.specs.push(this.std.get(extension.identifier));
      }
    }
  }
  return [extension, InlineContribution];
}

export const fallbackStyle = `
  affine-ext-block, affine-ext-block affine-ext-mount { display:block }
  .affine-paragraph-rich-text-wrapper:has(+ .affine-block-children-container > [data-ext-mirror]) { display:none }
  .affine-block-children-container:has(> [data-ext-mirror]:only-child) { padding-inline-start:0 !important }
  .affine-block-children-container:has(> [data-ext-mirror]:not(:only-child)) > [data-ext-mirror] { margin-inline-start:-24px }
  [data-testid='edgeless-note-container']:has([data-ext-canvas]) { padding:0 !important }
  [data-testid='edgeless-note-container'][data-collapse='false']:has([data-ext-canvas]) { height:var(--ext-canvas-height) !important }
  [data-testid='edgeless-note-container'] :has([data-ext-canvas]) { position:static !important; transform:none !important }
  affine-edgeless-note:has([data-ext-canvas]) [data-testid='edgeless-note-collapse-button'] { display:none !important }
  [data-ext-canvas] { position:absolute !important; inset:0; margin:0 !important; padding:0 !important }
  [data-ext-canvas] > .affine-block-component, [data-ext-canvas] > .affine-block-component > affine-ext-mount { height:100% }
  .affine-ext-retry { margin-inline-start:8px }
  affine-ext-block[data-ext-framed] { display:none }
  .affine-ext-frame affine-ext-mount { display:block }
  .affine-ext-frame[data-ext-fallback] ~ .affine-paragraph-rich-text-wrapper { display:none }
  [data-ext-slot] > .affine-block-children-container { padding-inline-start:0 !important }
  .affine-ext-add { font:inherit; color:var(--affine-text-secondary-color); background:none; border:0; padding:0 8px; cursor:pointer }
`;
