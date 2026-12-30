import { PluginError } from './errors';

export type Json =
  | null
  | boolean
  | string
  | number
  | Json[]
  | { [key: string]: Json };

export function copy<T>(value: T): T {
  if (value === undefined) {
    return value;
  }
  try {
    return JSON.parse(
      JSON.stringify(value, (_, item) => {
        if (
          ['function', 'symbol', 'bigint'].includes(typeof item) ||
          (typeof item === 'number' && !Number.isFinite(item))
        ) {
          throw new TypeError(`Unexpected ${typeof item}`);
        }
        return item;
      })
    );
  } catch (cause) {
    // Circular or too deep, or its own getter or toJSON failed.
    throw new PluginError('invalid', 'Expected JSON', { cause });
  }
}

/** With the keys of objects in one order, so that equal values look alike. */
export const sorted = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) {
    return value;
  }
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
  return Object.fromEntries(entries.map(([key, item]) => [key, sorted(item)]));
};

/**
 * The same text for equal values. The sync server writes the keys of an object
 * back in another order, so plain JSON of a synced value differs by device.
 */
export const stableText = (value: unknown) => JSON.stringify(sorted(value));
