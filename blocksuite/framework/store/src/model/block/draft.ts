import type { Store } from '../store/index.js';
import type { BlockModel } from './block-model.js';

type PropsInDraft = 'version' | 'flavour' | 'role' | 'id' | 'keys' | 'text';

type ModelProps<Model> = Model extends BlockModel<infer U> ? U : never;

const draftModelSymbol = Symbol('draftModel');

export type DraftModel<Model extends BlockModel = BlockModel> = Pick<
  Model,
  PropsInDraft
> & {
  children: DraftModel[];
  props: ModelProps<Model>;
  [draftModelSymbol]: true;
};

export function toDraftModel<Model extends BlockModel = BlockModel>(
  origin: Model
): DraftModel<Model> {
  const { id, version, flavour, role, keys, text, children } = origin;

  const props = origin.keys.reduce((acc, key) => {
    const target = origin.props;
    const value = target[key as keyof typeof target];
    return {
      ...acc,
      [key]: value,
    };
  }, {} as ModelProps<Model>);

  return {
    id,
    version,
    flavour,
    role,
    keys,
    text,
    children: children.map(toDraftModel),
    props,
  } as DraftModel<Model>;
}

/**
 * Put a block that is about to be copied into its mirror, so that clients
 * without its schema can read the copy too. See `Store.getMirror`.
 */
export function draftWithMirror(store: Store, draft: DraftModel): DraftModel {
  const mirror = store.getMirror(draft.id);
  if (!mirror) return draft;
  const parent = toDraftModel(mirror);
  const { frames } = store.schema.get(draft.flavour)?.model ?? {};
  return frames?.includes('children')
    ? parent
    : { ...parent, children: [draft] };
}
