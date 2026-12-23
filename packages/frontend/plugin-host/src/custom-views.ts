import { I18n } from '@affine/i18n';
import type { BlockComponent } from '@blocksuite/affine/std';
import type { InlineSpecs } from '@blocksuite/affine/std/inline';
import type { BaseTextAttributes, BlockModel } from '@blocksuite/affine/store';
import { z } from 'zod';

import {
  type BlockSpec,
  type Definition,
  inlineFields,
  type InlineSpec,
  readProperties,
} from './contributions';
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

// Two permanent host elements serve all plugins. Never keep a plugin class in
// the browser's permanent custom-element registry.
const definitions = new Map<string, Definition<BlockSpec>>();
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
        }

        set content(content: Content) {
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
  const { BlockComponent, BlockSelection } = shared['@blocksuite/affine/std'];
  const { html } = shared.lit;
  customElements.define(
    'affine-ext-block',
    class extends BlockComponent<BlockModel<Record<string, unknown>>> {
      /** The last stored fields that could not be read, to report them once. */
      private unreadable?: string;

      override connectedCallback() {
        super.connectedCallback();
        const parent = this.store.getParent(this.model.id);
        if (parent) {
          this.disposables.add(
            parent.propsUpdated.subscribe(() => this.requestUpdate())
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
              this.selection.update(selections =>
                selections.map(item =>
                  item.is(BlockSelection) && item.blockId === anchor.id
                    ? this.selection.create(BlockSelection, {
                        blockId: this.model.id,
                      })
                    : item
                )
              );
            }
          })
        );
      }

      private select(event: Event) {
        const path = event.composedPath();
        const inside = path.slice(0, path.indexOf(this));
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
        const text = String(this.model.props.text ?? '');
        const definition = definitions.get(flavour);
        this.toggleAttribute(
          'data-ext-mirror',
          !!definition && !!this.store.getMirror(id)
        );
        if (!definition) {
          return text;
        }
        const { lifetime, spec } = definition;
        const selected = this.selected$.value;
        this.role = 'group';
        this.ariaLabel = text;
        if (spec.label) {
          this.ariaRoleDescription = spec.label;
        }
        // Block selection does not move the focus.
        this.ariaCurrent = selected ? 'true' : null;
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
          ${content}
          <affine-block-selection
            .selected=${selected}
          ></affine-block-selection>
          ${
            this.store.readonly
              ? null
              : html`<block-zero-width .block=${this}></block-zero-width>`
          }
        </div>`;
      }

      private renderView(
        { lifetime, spec }: Definition<BlockSpec>,
        text: string,
        selected: boolean
      ) {
        const { id, flavour } = this.model;
        const props = readProperties(spec, field => this.model.props[field]);
        const content: Content = {
          lifetime,
          mount: spec.mount,
          fallback: text,
          canRetry: true,
          state: { selected },
          props: {
            id,
            flavour,
            docId: this.store.id,
            readonly: this.store.readonly,
            text,
            props,
          },
        };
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
  .affine-ext-retry { margin-inline-start:8px }
`;
