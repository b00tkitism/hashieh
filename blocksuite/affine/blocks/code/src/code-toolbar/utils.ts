import type { CodeBlockModel } from '@blocksuite/affine-model';
import { addBlockCopy } from '@blocksuite/store';

export const duplicateCodeBlock = (model: CodeBlockModel) => {
  const keys = model.keys as (keyof (typeof model)['props'])[];
  const values = keys.map(key => model.props[key]);
  const blockProps = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  const { text: _text, ...duplicateProps } = blockProps;

  const newProps = {
    text: model.props.text.clone(),
    ...duplicateProps,
  };

  return addBlockCopy(model, newProps);
};
