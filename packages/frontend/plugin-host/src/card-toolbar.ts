import { I18n } from '@affine/i18n';
import type { BlockStdScope } from '@blocksuite/affine/std';
import type { BlockModel, ExtensionType } from '@blocksuite/affine/store';

import type { modules } from './shared';

type Context = {
  std: BlockStdScope;
  getCurrentModel(): BlockModel | null;
  reset(): void;
};

const icons = {
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  duplicate: 'M9 9h11v11H9zM5 15H4V4h11v1M14.5 12v5m-2.5-2.5h5',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5',
};

/**
 * The toolbar of a selected custom block. AFFiNE shows one only for a flavour
 * with a module of its own. Plugin commands join from the module for all
 * blocks, see EditorBridge.setup.
 */
export function cardToolbar(
  shared: typeof modules,
  flavour: string
): ExtensionType {
  const { Slice } = shared['@blocksuite/affine/store'];
  const { html } = shared.lit;
  const run = {
    copy: ({ clipboard, store }: BlockStdScope, model: BlockModel) =>
      clipboard.copySlice(Slice.fromModels(store, [model])),
    async duplicate({ clipboard, store }: BlockStdScope, model: BlockModel) {
      const anchor = store.getAnchor(model);
      const parent = store.getParent(anchor);
      if (parent) {
        store.captureSync();
        await clipboard.duplicateSlice(
          Slice.fromModels(store, [model]),
          store,
          parent.id,
          parent.children.indexOf(anchor) + 1
        );
      }
    },
    async delete({ selection, store }: BlockStdScope, model: BlockModel) {
      store.captureSync();
      store.deleteBlock(model);
      selection.clear(['note']);
    },
  };
  const titles = {
    copy: I18n['Copy'],
    duplicate: I18n['com.affine.header.option.duplicate'],
    delete: I18n['Delete'],
  };
  const button = (context: Context, name: keyof typeof run) => {
    const title = titles[name]();
    const click = () => {
      const model = context.getCurrentModel();
      if (model) {
        run[name](context.std, model).catch(console.error);
      }
      if (name === 'delete') {
        context.reset();
      }
    };
    return html`<editor-icon-button
      aria-label=${title}
      .tooltip=${title}
      .iconContainerPadding=${2}
      @click=${click}
    >
      <svg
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
        <path d=${icons[name]}></path>
      </svg>
    </editor-icon-button>`;
  };
  const group = {
    // After the commands of plugins.
    id: 'y.clipboard',
    placement: 2,
    when: ({ std }: Context) => !std.store.readonly,
    content: (context: Context) =>
      html`${button(context, 'copy')}${button(context, 'duplicate')}${button(
        context,
        'delete'
      )}`,
  };
  const id = `custom:${flavour}`;
  return {
    setup: di => {
      di.addFactory(
        {
          identifierName: 'AffineToolbarModuleIdentifier',
          variant: id,
        } as never,
        () => ({ id: { variant: id }, config: { actions: [group] } })
      );
    },
  };
}
