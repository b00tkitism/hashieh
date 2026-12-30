import { errorText, PluginError } from './errors';

/** What plugins can pass to each other. Mirrors ServiceValue in the SDK. */
export type ServiceValue =
  | null
  | undefined
  | boolean
  | number
  | string
  | ArrayBuffer
  | Blob
  | ServiceValue[]
  | { [key: string]: ServiceValue };

export const mebibyte = 1024 * 1024;
/** For the arguments or the result of one call. */
export const callBytes = 64 * mebibyte;
/** For an event, which each listener gets a copy of. */
export const eventBytes = mebibyte;

/** The author's own objects have this prototype, in any realm, or none. */
function isPlain(value: object) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/**
 * Detach a value before another plugin gets it. Unlike JSON, this never leaves
 * something out in silence: what cannot be passed on is refused by name.
 */
export function copyValue(value: unknown, limit: number): ServiceValue {
  let bytes = 0;
  const parents = new Set<object>();
  const count = (size: number) => {
    bytes += size;
    if (bytes > limit) {
      throw new PluginError(
        'limit',
        `More than ${limit / mebibyte} MB at once. Pass a Blob instead.`
      );
    }
  };
  const visit = (item: unknown): ServiceValue => {
    count(8);
    if (item === null || item === undefined || typeof item === 'boolean') {
      return item;
    }
    if (typeof item === 'string') {
      count(item.length * 2);
      return item;
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      return item;
    }
    if (typeof item !== 'object') {
      throw new TypeError(
        `Cannot pass ${typeof item === 'number' ? item : typeof item}`
      );
    }
    if (item instanceof ArrayBuffer) {
      count(item.byteLength);
      return item.slice(0);
    }
    if (item instanceof Blob) {
      // Its content never changes and is not copied, so it does not count.
      return structuredClone(item);
    }
    const list = Array.isArray(item);
    if (!list && !isPlain(item)) {
      throw new TypeError(
        `Cannot pass ${item.constructor?.name || 'a class instance'}`
      );
    }
    if (parents.has(item)) {
      throw new TypeError('Cannot pass an object that contains itself');
    }
    parents.add(item);
    // By index, because map() skips the holes of an array.
    const copy = list
      ? Array.from(item as unknown[], visit)
      : Object.fromEntries(
          Object.entries(item).map(([key, field]) => {
            count(key.length * 2);
            return [key, visit(field)];
          })
        );
    parents.delete(item);
    return copy;
  };
  try {
    return visit(value);
  } catch (cause) {
    // Its own getter can fail too, and very deep values end the stack.
    throw cause instanceof PluginError
      ? cause
      : new PluginError(
          'invalid',
          `${errorText(cause)}. Plugins exchange JSON values, ArrayBuffer and Blob.`,
          { cause }
        );
  }
}
