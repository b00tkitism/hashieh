import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';
import { page } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

// One browser profile with its own storage. Each start is a new page load.
export function createDevice(root, globals = {}, options = {}) {
  const values = new Map();
  const releases = new Map();
  const serverKey = 'affine:trusted-plugin-server';
  const localStorage = {
    get length() {
      return values.size;
    },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
  const indexedDB = new IDBFactory();
  const device = {
    account: 'alice',
    requests: [],
    /** Return a response, or null for the published file. */
    respond: null,
    /** Session lookups so far, and an answer to give instead of the account. */
    sessions: 0,
    session: null,
    select: address =>
      values.set(`extensions:${device.account}:${serverKey}`, address),
    approved: id =>
      localStorage.getItem(`extensions:${device.account}:enabled:${id}`),
    approve: (id, version) =>
      localStorage.setItem(
        `extensions:${device.account}:enabled:${id}`,
        device.approval(id, version)
      ),
    approval: (id, version) =>
      savedApproval(
        new URL('..', root).href.slice(0, -1),
        catalogEntry(id, contents(id, version))
      ),
    publish: (id, version, assets) =>
      releases.set(id, contents(id, version, assets)),
    /** Publish a manifest with other fields than the usual ones. */
    release: (id, version, changes, assets) =>
      releases.set(id, contents(id, version, assets, changes)),
    withdraw: id => releases.delete(id),
    /** What the app from before SDK 1.0 left here for a plugin it approved. */
    async approvedEarlier(id, version, changes, saved = 'sha256:') {
      const files = contents(id, version, {}, earlierFields(changes));
      const entry = catalogEntry(id, files);
      const base = new URL(`${id}/`, root).href;
      const approval = savedApproval(
        new URL('..', root).href.slice(0, -1),
        entry
      );
      await records('readwrite', store => {
        for (const [file, bytes] of Object.entries(files)) {
          const key = `${base}${file}#sha256=${entry.files[file]}`;
          store.put(new Blob([bytes]), key);
        }
        const descriptor = JSON.stringify(entry);
        return store.put(new Blob([descriptor]), `${base}#${approval}`);
      });
      localStorage.setItem(
        `extensions:${device.account}:enabled:${id}`,
        approval.replace('sha256:', saved)
      );
    },
    /** What the catalog marks as unsafe: hashes, by plugin. */
    revoked: new Map(),
    keys: async base =>
      (await records('readonly', store => store.getAllKeys())).filter(key =>
        key.startsWith(base)
      ),
    async forget(match) {
      for (const key of (await device.keys('')).filter(match)) {
        await records('readwrite', store => store.delete(key));
      }
    },
  };
  // Node cannot import blob URLs. loadModule() may turn import() into require().
  const renderer = 'data:text/javascript,export {}';
  const mocks = { [renderer]: {} };
  class TestURL extends URL {
    static createObjectURL = () => renderer;
    static revokeObjectURL() {}
  }
  device.globals = {
    indexedDB,
    IDBKeyRange,
    localStorage,
    URL: TestURL,
    async fetch(url, init, window) {
      if (url === '/api/auth/session') {
        device.sessions++;
        const failure = await device.session?.();
        if (failure) {
          return failure;
        }
        return Response.json({ user: { id: device.account } });
      }
      device.requests.push(url);
      const response =
        (await window?.respond?.(url, init)) ??
        (await device.respond?.(url, init));
      if (response) {
        return response;
      }
      const { pathname } = new URL(url);
      if (pathname.endsWith('/index.json')) {
        return Response.json(
          Array.from(releases, ([id, files]) => ({
            ...catalogEntry(id, files),
            revoked: device.revoked.get(id),
          }))
        );
      }
      for (const [id, files] of releases) {
        const [, file] = pathname.split(`/${id}/`);
        if (file && Object.hasOwn(files, file)) {
          return new Response(files[file]);
        }
      }
      return new Response(null, { status: 404 });
    },
    ...globals,
  };

  // Not within open(): there, fetch() would keep each loaded page in memory.
  function globalsOf(window) {
    const fetch = (url, init) => device.globals.fetch(url, init, window);
    return { ...device.globals, fetch };
  }

  function records(mode, run) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('affine-plugins-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('files');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const tx = request.result.transaction('files', mode);
        const job = run(tx.objectStore('files'));
        tx.oncomplete = () => resolve(job.result);
        request.result.close();
      };
    });
  }

  // Bundling takes real time, so tests with a fake clock open the page first.
  // Give `window` a `respond` that answers it alone, before that of the device.
  device.open = async window => {
    const globals = window ? globalsOf(window) : device.globals;
    const api = await loadModule('../src/startup.ts', globals, mocks);
    const { Host } = await loadModule('../src/host.ts', globals, mocks);
    return () => start(api, Host);
  };
  device.start = async () => (await device.open())();

  async function start(api, Host) {
    if (!localStorage.getItem(`extensions:${device.account}:${serverKey}`)) {
      device.select(root);
    }
    const storage = api.accountStorage();
    const host = new Host({
      version: '0.27.5',
      platform: 'web',
      page: page(),
      modules: {},
      storage,
      setEnabled: async (id, enabled, source) =>
        api.setSourceEnabled(storage, id, enabled, source),
      ...options,
    });
    const found = await api.discoverSources('web', storage, host.errors, {
      version: '0.27.5',
    });
    host.account = found.account;
    host.server = found.server;
    await host.load(found.sources, found.withdrawn);
    await host.start();
    // Cleanup and repairs continue after startup.
    await host.maintained;
    // The user closes a page before the next one. No event says so here.
    await host.guard.leave();
    return { host, errors: host.errors.map(String) };
  }
  device.select(root);
  return device;
}

/** The fields that a manifest from before SDK 1.0 has instead. */
export const earlierFields = changes => ({
  sdkVersion: undefined,
  apiVersion: '^1.4.0',
  ...changes,
});

function contents(id, version, assets = {}, changes = {}) {
  return {
    'affine-plugin.json': JSON.stringify({
      id,
      version,
      name: id,
      sdkVersion: '1.0.0',
      tier: 'stable',
      platforms: ['web'],
      main: 'dist/renderer.js',
      ...changes,
    }),
    'dist/renderer.js': `export const version = '${version}'`,
    ...assets,
  };
}
