import * as Y from 'yjs';
import type { z } from 'zod';

import { SYS_KEYS } from '../../consts.js';
import { isPureObject } from '../../reactive/index.js';
import type { Schema } from '../../schema/index.js';
import type { BlockModel } from '../block/block-model.js';
import type { BlockProps, YBlock } from '../block/types.js';
import type { BlockSchema } from '../block/zod.js';
import { internalPrimitives } from '../block/zod.js';

/** The paths and values under which a block with flat data stores its props. */
export function flattenProps(props: Record<string, unknown>) {
  const flat: Record<string, unknown> = {};
  const visit = (value: unknown, path: string) => {
    if (isPureObject(value)) {
      Object.entries(value).forEach(([key, value]) =>
        visit(value, path ? `${path}.${key}` : key)
      );
    } else {
      flat[path] = value;
    }
  };
  visit(props, '');
  return flat;
}

export function syncBlockProps(
  schema: z.infer<typeof BlockSchema>,
  model: BlockModel,
  yBlock: YBlock,
  props: Partial<BlockProps>
) {
  const defaultProps = schema.model.props?.(internalPrimitives) ?? {};

  Object.entries(props).forEach(([key, value]) => {
    if (SYS_KEYS.has(key)) return;
    if (value === undefined) return;

    // @ts-expect-error allow props
    model.props[key] = value;
  });

  if (schema.model.lazyDefaults) return;

  // set default value
  Object.entries(defaultProps).forEach(([key, value]) => {
    const notExists =
      !yBlock.has(`prop:${key}`) || yBlock.get(`prop:${key}`) === undefined;
    if (!notExists) {
      return;
    }

    // @ts-expect-error allow props
    model[key] = value;
  });
}

/** Whether a block has all that its model needs. */
export function isComplete(schema: Schema, yBlock: YBlock) {
  const [id, flavour] = [yBlock.get('sys:id'), yBlock.get('sys:flavour')];
  return (
    !!id &&
    typeof id === 'string' &&
    typeof flavour === 'string' &&
    !!schema.resolve(flavour) &&
    yBlock.get('sys:children') instanceof Y.Array
  );
}
