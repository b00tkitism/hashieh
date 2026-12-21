import type { BaseTextAttributes, BlockModel } from '@blocksuite/affine/store';
import { z } from 'zod';

import {
  type BlockSpec,
  type Definition,
  inlineFields,
  type InlineSpec,
} from './contributions';
import { assertSynchronous, type Disposable, type Lifetime } from './lifetime';
import type { Mount } from './plugin';
import type { modules } from './shared';

type Modules = typeof modules;
type Content = {
  lifetime: Lifetime;
  mount: Mount;
  props: Record<string, unknown>;
  fallback: string;
};

// Two permanent host elements serve all plugins. Never keep a plugin class in
// the browser's permanent custom-element registry.
const definitions = new Map<string, Definition<BlockSpec>>();
function defineViews(shared: Modules) {
  if (!customElements.get('affine-ext-mount')) {
    customElements.define(
      'affine-ext-mount',
      class extends HTMLElement {
        private value?: Content;
        private key?: string;
        private cleanup?: Disposable;

        set content(next: Content) {
          const key = JSON.stringify(next.props);
          if (
            this.key === key &&
            next.mount === this.value?.mount &&
            next.lifetime === this.value.lifetime
          ) {
            return;
          }
          this.cleanup?.dispose();
          this.value = next;
          this.key = key;
          this.attach();
        }

        connectedCallback() {
          this.attach();
        }

        disconnectedCallback() {
          this.cleanup?.dispose();
        }

        private attach() {
          if (!this.isConnected || !this.value || this.cleanup) {
            return;
          }
          const { mount, props, fallback, lifetime } = this.value;
          this.textContent = fallback;
          if (lifetime.disposed) {
            return;
          }
          try {
            // A Lit or React mount may retain state on its container. Never
            // reuse a detached render root for the next snapshot.
            const container = document.createElement('span');
            container.style.display = 'contents';
            this.replaceChildren(container);
            const instance = mount(container, structuredClone(props));
            assertSynchronous(instance, 'Custom view');
            if (typeof instance?.dispose !== 'function') {
              throw new Error('Custom view must return a disposable');
            }
            this.cleanup = lifetime.add(() => {
              this.cleanup = undefined;
              try {
                instance.dispose();
              } finally {
                this.textContent = fallback;
              }
            });
          } catch (error) {
            this.textContent = fallback;
            console.error('Custom view failed', error);
          }
        }
      }
    );
  }
  if (customElements.get('affine-ext-block')) {
    return;
  }
  const { BlockComponent } = shared['@blocksuite/affine/std'];
  const { html } = shared.lit;
  customElements.define(
    'affine-ext-block',
    class extends BlockComponent<BlockModel<Record<string, unknown>>> {
      override connectedCallback() {
        super.connectedCallback();
        const parent = this.store.getParent(this.model.id);
        if (parent) {
          this.disposables.add(
            parent.propsUpdated.subscribe(() => this.requestUpdate())
          );
        }
      }

      override renderBlock() {
        const { id, flavour } = this.model;
        const text = this.model.text?.toString() ?? '';
        const definition = definitions.get(flavour);
        const parent = this.store.getParent(id);
        const mirrored =
          definition &&
          parent?.flavour === 'affine:paragraph' &&
          parent.children.length === 1 &&
          parent.text?.toString() === text;
        this.toggleAttribute('data-ext-mirror', !!mirrored);
        if (!definition) {
          return text;
        }
        const { lifetime, spec } = definition;
        const props = { ...spec.defaults };
        for (const [field, value] of Object.entries(props)) {
          const actual = this.model.props[field];
          if (typeof actual === typeof value) {
            props[field] = actual as typeof value;
          }
        }
        const content: Content = {
          lifetime,
          mount: spec.mount,
          fallback: text,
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
    });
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
                    ><affine-ext-mount .content=${content}></affine-ext-mount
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
  affine-ext-block affine-ext-mount {display:block}
  .affine-paragraph-rich-text-wrapper:has(+ .affine-block-children-container > [data-ext-mirror]) { display:none }
  .affine-block-children-container:has(> [data-ext-mirror]) { padding-inline-start:0 !important }
`;
