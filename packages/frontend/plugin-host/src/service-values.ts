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
  let fields = 0;
  const maxFields = 100_000;
  const parents = new Set<object>();
  const count = (size: number) => {
    bytes += size;
    if (bytes > limit) {
      throw new PluginError(
        'limit',
        `More than ${limit / mebibyte} MB at once.`
      );
    }
  };
  const visit = (item: unknown): ServiceValue => {
    if (++fields > maxFields)
      throw new PluginError('limit', 'Too many service values');
    if (parents.size > 64) throw new TypeError('Service value is too deep');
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
    if (item instanceof ArrayBuffer || item instanceof Blob) {
      // Use the built-in getter even when the value shadows its own size.
      const descriptor =
        item instanceof ArrayBuffer
          ? Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')
          : Object.getOwnPropertyDescriptor(Blob.prototype, 'size');
      if (!descriptor?.get) throw new TypeError('Unknown binary size');
      count(descriptor.get.call(item));
      return structuredClone(item);
    }
    const list = Array.isArray(item);
    if (!list && !isPlain(item)) {
      const type = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(item),
        'constructor'
      )?.value;
      const name =
        typeof type === 'function' &&
        Object.getOwnPropertyDescriptor(type, 'name')?.value;
      throw new TypeError(`Cannot pass ${name || 'a class instance'}`);
    }
    if (parents.has(item)) {
      throw new TypeError('Cannot pass an object that contains itself');
    }
    parents.add(item);
    const read = (key: string) => {
      const field = Object.getOwnPropertyDescriptor(item, key);
      if (field && !('value' in field)) {
        throw new TypeError('Cannot pass an accessor');
      }
      return visit(field?.value);
    };
    let copy: ServiceValue;
    if (list) {
      // Do not invoke user iterators or inherited accessors for holes.
      if (item.length > maxFields - fields)
        throw new PluginError('limit', 'Too many service values');
      copy = Array.from({ length: item.length }, (_, i) => read(String(i)));
    } else {
      const keys = Object.keys(item);
      if (keys.length > maxFields - fields)
        throw new PluginError('limit', 'Too many service values');
      copy = Object.fromEntries(
        keys.map(key => {
          count(key.length * 2);
          return [key, read(key)];
        })
      );
    }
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
