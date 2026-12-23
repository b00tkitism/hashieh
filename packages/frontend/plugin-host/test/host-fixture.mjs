import { loadModule } from './load-module.mjs';

const { Host } = await loadModule('../src/host.ts');

export const memory = () => {
  const map = new Map();
  return {
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
    keys: () => [...map.keys()],
  };
};

/** A page with nothing to wait for. In the app, plugins stay watched longer. */
export const page = (changes = {}) => ({
  window: crypto.randomUUID(),
  startedAt: Date.now(),
  seesReloads: true,
  endsHidden: true,
  lateMs: 0,
  settleMs: 0,
  beatMs: 100,
  others: async () => new Set(),
  stay: async () => () => {},
  ...changes,
});

export const createHost = (options = {}, Type = Host) =>
  new Type({
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage: memory(),
    page: page(),
    ...options,
  });

export const fixture = (id, changes = {}, plugin = {}) => ({
  installed: true,
  enabled: true,
  approval: 'sha256:fixture',
  assets: new Map(),
  base: 'https://example.test/plugins/' + id + '/',
  manifest: {
    id,
    version: '1.0.0',
    name: id,
    main: 'dist/renderer.js',
    tier: 'stable',
    platforms: ['web'],
    sdkVersion: '1.0.0',
    ...changes,
  },
  load: async () => plugin,
});
export const id = 'org.example.test';
export const dependencyId = 'org.example.dependency';
