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

/**
 * What the workers of all pages write to the disk, without a browser. `end`
 * takes a page away: its file stays as it was, or with these changes.
 */
export function disk() {
  const files = new Map();
  const saved = {};
  const gone = new Set();
  return {
    files,
    saved,
    witness: name => () => ({
      note: start => gone.has(name) || files.set(name, { start, open: true }),
      written: async () => {},
      async change(change) {
        if (gone.has(name)) {
          return;
        }
        const others = [...files].filter(([key]) => key !== name);
        const { state, done = [] } = change(saved.state, new Map(others));
        saved.state = structuredClone(state);
        done.forEach(key => files.get(key).open || files.delete(key));
      },
    }),
    end(name, changes) {
      const { start = { plugins: {} } } = files.get(name) ?? {};
      gone.add(name);
      files.set(name, { start: { ...start, ...changes }, open: false });
    },
  };
}

/** A page with nothing to wait for. In the app, plugins stay watched longer. */
export const page = ({ files = disk(), ...changes } = {}) => {
  const { window = crypto.randomUUID() } = changes;
  return {
    window,
    witness: files.witness(window),
    seesReloads: true,
    endsHidden: true,
    settleMs: 0,
    ...changes,
  };
};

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

/**
 * Let the host lose patience with the activate() of this plugin at once, but
 * not with what comes before it, which can take long on a busy computer.
 */
export function impatient(host, source, ms = 10) {
  return {
    ...source,
    async load(...args) {
      const plugin = await source.load(...args);
      host.options.timeout = ms;
      return plugin;
    },
  };
}
