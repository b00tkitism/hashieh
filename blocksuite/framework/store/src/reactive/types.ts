import type {
  Array as YArray,
  Map as YMap,
  Text as YText,
  Transaction,
} from 'yjs';

import type { Text } from './text/index.js';

export type UnRecord = Record<string, unknown>;

export type Native2Y<T> =
  T extends Record<string, infer U>
    ? YMap<U>
    : T extends Array<infer U>
      ? YArray<U>
      : T;

export type TransformOptions = {
  deep?: boolean;
  transform?: (value: unknown, origin: unknown) => unknown;
};

export type ProxyOptions<T> = {
  /**
   * `transaction` is there when Yjs reports a change. It has made all of its
   * changes by then, and reports the others right after this one.
   */
  onChange?: (data: T, isLocal: boolean, transaction?: Transaction) => void;
  /**
   * What the model has made of each shared text so far. A `Text` listens to its
   * shared text for good, so another one for the same text would add up.
   */
  texts?: WeakMap<YText, Text>;
};
