import { type Map as YMap, Text as YText, type YMapEvent } from 'yjs';

import { holds } from '../holds';
import { y2Native } from '../native-y';
import type { Text } from '../text';
import type { UnRecord } from '../types';
import {
  deleteEmptyObject,
  getFirstKey,
  isEmptyObject,
  keyWithoutPrefix,
} from './utils';

type YEventHandlerOptions = {
  event: YMapEvent<unknown>;
  /** Take over only what differs from the model. */
  force: boolean;
  texts: WeakMap<YText, Text>;
  yMap: YMap<unknown>;
  proxy: UnRecord;
  stashed: Set<string | number>;
  updateWithYjsSkip: (fn: () => void) => void;
  transform: (key: string, value: unknown, origin: unknown) => unknown;
  onChange?: (key: string, isAdd: boolean) => void;
};

// Update proxy when yjs map changes. Returns whether there was anything to do.
export const getYEventHandler = (options: YEventHandlerOptions) => {
  const { event, force, proxy, yMap } = options;
  let changed = false;
  const { keysChanged, changes } = event;

  keysChanged.forEach(key => {
    const type = changes.keys.get(key);
    if (!type) return;
    if (force) {
      const current = keyWithoutPrefix(key)
        .split('.')
        .reduce<unknown>((acc, name) => (acc as UnRecord)?.[name], proxy);
      if (holds(current, yMap.get(key))) return;
    }
    changed = true;

    if (type.action === 'update' || type.action === 'add') {
      return handleUpdateOrAdd(key, options);
    }
    if (type.action === 'delete') {
      return handleDelete(key, options);
    }
  });
  return changed;
};

function isStashed(key: string, stashed: Set<string | number>) {
  const keyName: string = keyWithoutPrefix(key);
  const firstKey = getFirstKey(keyName);
  return stashed.has(firstKey);
}

function handleUpdateOrAdd(
  key: string,
  {
    yMap,
    proxy,
    stashed,
    updateWithYjsSkip,
    transform,
    onChange,
    texts,
  }: YEventHandlerOptions
) {
  if (isStashed(key, stashed)) {
    return;
  }
  const keyName: string = keyWithoutPrefix(key);
  const firstKey = getFirstKey(keyName);
  updateWithYjsSkip(() => {
    const value = yMap.get(key);
    const known = value instanceof YText ? texts.get(value) : undefined;
    const keys = keyName.split('.');
    void keys.reduce((acc, key, index, arr) => {
      if (!acc[key] && index !== arr.length - 1) {
        acc[key] = {};
      }
      if (index === arr.length - 1) {
        acc[key] =
          known ??
          y2Native(value, {
            transform: (value, origin) => transform(firstKey, value, origin),
          });
      }
      return acc[key] as UnRecord;
    }, proxy as UnRecord);
  });
  onChange?.(firstKey, false);
}

function handleDelete(
  key: string,
  { proxy, stashed, updateWithYjsSkip, onChange }: YEventHandlerOptions
) {
  if (isStashed(key, stashed)) {
    return;
  }
  const keyName: string = keyWithoutPrefix(key);
  const firstKey = getFirstKey(keyName);
  updateWithYjsSkip(() => {
    const keys = keyName.split('.');
    void keys.reduce((acc, key, index) => {
      if (index === keys.length - 1) {
        delete acc[key];
        let curr = acc;
        let parentKey = keys[index - 1];
        let parent = proxy as UnRecord;
        let path = keys.slice(0, -2);

        for (let i = keys.length - 2; i > 0; i--) {
          for (const pathKey of path) {
            parent = parent[pathKey] as UnRecord;
          }
          if (!isEmptyObject(curr)) {
            break;
          }
          deleteEmptyObject(curr, parentKey, parent);
          curr = parent;
          parentKey = keys[i - 1];
          path = path.slice(0, -1);
          parent = proxy as UnRecord;
        }
      }
      return acc[key] as UnRecord;
    }, proxy as UnRecord);
  });
  onChange?.(firstKey, false);
}
