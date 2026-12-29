// Portable, single-stroke shortcuts only. No unmodified characters, media
// keys, AltGr combinations, or Control+Alt+function keys reserved on Linux.
export const systemShortcutKey = (key: unknown): key is string =>
  typeof key === 'string' &&
  key.length <= 24 &&
  /^\$mod\+(?:Shift\+F(?:[1-9]|1[0-2])|Alt\+Shift\+[A-Z])$/.test(key);
