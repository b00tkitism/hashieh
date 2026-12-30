import { generateKeyBetween } from 'fractional-indexing';

function hasSamePrefix(a: string, b: string) {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * generate a key between a and b, the result key is always satisfied with a < result < b.
 * the key always has a random suffix, so there is no need to worry about collision.
 *
 * Inputs may also be the short, unsuffixed keys of built-in workspace fields.
 */
export function generateFractionalIndexingKeyBetween(
  a: string | null,
  b: string | null
) {
  const randomSize = 32;
  function postfix(length: number = randomSize) {
    const chars =
      '123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
    const values = new Uint8Array(length);
    crypto.getRandomValues(values);
    let result = '';
    for (let i = 0; i < length; i++) {
      result += chars.charAt(values[i] % chars.length);
    }
    return result;
  }

  if (a !== null && b !== null && a >= b) {
    throw new Error('a should be smaller than b');
  }

  // get the subkey in full key
  // e.g.
  // a0xxxx -> a
  // a0x0xxxx -> a0x
  function subkey(key: string | null) {
    if (key === null) {
      return null;
    }
    if (key.length <= randomSize + 1) {
      // no subkey
      return key;
    }
    const splitAt = key.substring(0, key.length - randomSize - 1);
    return splitAt;
  }

  const aSubkey = subkey(a);
  const bSubkey = subkey(b);

  // Use full keys when the random suffix is what orders the neighbors.
  const full =
    aSubkey !== null && bSubkey !== null && hasSamePrefix(aSubkey, bSubkey);
  const left = full ? a : aSubkey;
  const right = full ? b : bSubkey;
  let key = generateKeyBetween(left, right);
  // A short native key such as a0000001 can sort before a0 + the random
  // suffix. Choose an earlier prefix before attaching the suffix.
  if (right?.startsWith(key + '0')) {
    key = generateKeyBetween(left, key);
  }
  return key + '0' + postfix();
}
