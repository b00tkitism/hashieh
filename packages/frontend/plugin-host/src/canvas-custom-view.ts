import type {
  Container,
  ServiceIdentifier,
} from '@blocksuite/affine/global/di';
import type {
  ToolbarAction,
  ToolbarContext,
  ToolbarModule,
} from '@blocksuite/affine/shared/services';
import {
  type GfxViewInteractionConfig,
  GfxViewInteractionIdentifier,
} from '@blocksuite/affine/std/gfx';
import type * as Y from 'yjs';

import { blockInNote, forCanvas } from './canvas-custom';
import { definitionOf } from './custom-views';

type Model = {
  id: string;
  store: { spaceDoc: Y.Doc };
};

/** The registered block of any plugin that makes up this note. */
export function customElementOf({ id, store }: Model) {
  const found = blockInNote(store.spaceDoc.getMap('blocks'), id);
  const definition = found && definitionOf(found.flavour);
  return definition && forCanvas(definition.spec)
    ? { ...found, ...definition, spec: definition.spec }
    : undefined;
}

// These give a note another size: the height of its text, or another scale.
const sizeActions = new Set(['f.auto-height', 'g.scale']);

/** A view of a plugin has no text to follow, and only its handles resize it. */
function setupToolbar(di: Container) {
  const key = {
    identifierName: 'AffineToolbarModuleIdentifier',
    variant: 'affine:surface:note',
  } as ServiceIdentifier<ToolbarModule>;
  const original = di.getFactory(key);
  if (!original) {
    return;
  }
  di.override(key, provider => {
    const { config, ...module } = original(provider);
    const actions = config.actions.map((action: ToolbarAction) => {
      if (!sizeActions.has(action.id)) {
        return action;
      }
      const { when } = action;
      return {
        ...action,
        when: (context: ToolbarContext) =>
          !context
            .getSurfaceModels()
            .some(({ id }) => customElementOf({ id, store: context.store })) &&
          (typeof when === 'function' ? when(context) : (when ?? true)),
      };
    });
    return { ...module, config: { ...config, actions } };
  });
}

/** Let the plugin's block decide how the note around it can be resized. */
export function setupCustomElements(di: Container) {
  setupToolbar(di);
  const key = GfxViewInteractionIdentifier('affine:note');
  const original = di.getFactory(key);
  if (!original) {
    return;
  }
  di.override(key, provider => {
    const base = original(provider) as GfxViewInteractionConfig;
    return {
      ...base,
      keepsSize: model => !!customElementOf(model as unknown as Model),
      handleResize: context => {
        const custom = customElementOf(context.model as unknown as Model);
        if (!custom) {
          return base.handleResize?.(context) ?? {};
        }
        const { minSize = [24, 24], resize = 'free' } = custom.spec.canvas;
        return {
          beforeResize: ({ set }) =>
            set({
              minWidth: minSize[0],
              minHeight: minSize[1],
              lockRatio: resize === 'aspect',
              ...(resize === 'none' && { allowedHandlers: [] }),
            }),
        };
      },
      handleSelection: context => {
        const { gfx, model } = context;
        const custom = customElementOf(model as unknown as Model);
        // The caret goes into an editable text as into that of a note.
        if (!custom || custom.spec.editableText) {
          return base.handleSelection?.(context) ?? {};
        }
        return {
          // As with a note, a second click goes into the view. There is no text
          // of the note to put the caret in.
          onSelect: event => {
            const again =
              event.selected &&
              !event.multiSelect &&
              (gfx.selection.has(model.id) || gfx.selection.editing);
            if (!again || model.isLocked()) {
              return event.default(event);
            }
            gfx.selection.set({ elements: [model.id], editing: true });
            return true;
          },
        };
      },
    } satisfies GfxViewInteractionConfig;
  });
}
