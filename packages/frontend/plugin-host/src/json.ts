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
