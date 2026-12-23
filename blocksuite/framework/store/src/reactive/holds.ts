import { AbstractType } from 'yjs';

import { Boxed } from './boxed.js';
import { proxies } from './memory.js';
import { Text } from './text/index.js';

/** Whether a model that has `native` already follows `shared`. */
export function holds(native: unknown, shared: unknown) {
  if (native instanceof Text) {
    return native.yText === shared;
  }
  if (native instanceof Boxed) {
    return native.yMap === shared;
  }
  if (shared instanceof AbstractType) {
    const reactive = proxies.get(shared);
    return !!reactive && reactive.proxy === native;
  }
  return Object.is(native, shared);
}
