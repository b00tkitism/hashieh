export function double(n) {
  return n * 2;
}
globalThis.onPluginEvent('question', n =>
  globalThis.emitPluginEvent('answer', n)
);
export function exit() {
  process.exit(17);
}
