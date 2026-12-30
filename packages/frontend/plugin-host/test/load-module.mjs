import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

// The tests and the host must use the same Yjs classes.
const require = createRequire(import.meta.url);
export const Y = require('yjs');

// Many tests load the same module again, once for every page they open. The
// code is built and compiled once, and still runs anew each time.
const built = new Map();
const compiled = new Map();

function code(path, mocks, options) {
  const settings = {
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    format: 'cjs',
    platform: 'node',
    bundle: true,
    external: ['yjs', ...Object.keys(mocks)],
    write: false,
    ...options,
  };
  const run = async () => (await build(settings)).outputFiles[0].text;
  if (settings.plugins) {
    return run();
  }
  const key = JSON.stringify(settings);
  if (!built.has(key)) {
    built.set(key, run());
  }
  return built.get(key);
}

export async function loadModule(path, globals = {}, mocks = {}, options = {}) {
  const text = await code(path, mocks, options);
  const module = { exports: {} };
  // The editor prepares an image for drags as soon as it loads.
  const values = {
    BUILD_CONFIG: { deploymentPlugins: false },
    ...('Image' in globalThis ? {} : { Image: class {} }),
    ...globals,
  };
  const names = Object.keys(values).join();
  const known = compiled.get(names) ?? new Map();
  const evaluate =
    known.get(text) ?? new Function('module', 'require', names, text);
  compiled.set(names, known.set(text, evaluate));
  const load = name =>
    Object.hasOwn(mocks, name) ? mocks[name] : require(name);
  evaluate(module, load, ...Object.values(values));
  return module.exports;
}
