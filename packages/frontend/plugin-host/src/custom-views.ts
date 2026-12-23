import { I18n } from '@affine/i18n';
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
  fallback: string;
  /** Offer to mount a view again that failed. */
  canRetry?: boolean;
};

/** What uses a click itself, so that it does not select the block around it. */
const controls =
  'a, button, input, select, textarea, label, summary, audio, video, iframe, [tabindex], [contenteditable]:not([contenteditable="false"]), [role="button"], [role="link"], [role="checkbox"], [role="switch"], [role="tab"], [role="menuitem"], [role="slider"]';

// Two permanent host elements serve all plugins. Never keep a plugin class in
// the browser's permanent custom-element registry.
const definitions = new Map<string, Definition<BlockSpec>>();
function defineViews(shared: Modules) {
  if (!customElements.get('affine-ext-mount')) {
    customElements.define(
      'affine-ext-mount',
      class extends HTMLElement {
        private value?: Content;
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

        set content(next: Content) {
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
    renderer: ({ delta }) => {
      const props = Object.fromEntries(
        fields.map(key => {
          const value = delta.attributes?.[key];
          return [key, typeof value === 'string' ? value : ''];
        })
      );
      const token = tokenFor(props[name]);
      const content: Content = {
        lifetime,
        mount: spec.mount,
        props,
        fallback: token,
      };
      // The hidden v-text preserves UTF-16 offsets. Adjacent text can inherit
      // the same mark, and Yjs can coalesce identical tokens into a single run.
      return html`${delta.insert
        .split(token)
        .map(
          (insert, index) =>
            html`${
              index
                ? html`<span contenteditable="false"
                    ><affine-ext-mount
                      data-range-sync-exclude="true"
                      .content=${content}
                    ></affine-ext-mount
                    ><v-text hidden .str=${token}></v-text
                  ></span>`
                : null
            }${
              insert
                ? html`<affine-text
                    .delta=${{ ...delta, insert }}
                  ></affine-text>`
                : html`<v-text></v-text>`
            }`
        )}`;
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
