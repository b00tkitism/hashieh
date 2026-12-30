import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDevice } from './device-fixture.mjs';
import { dependencyId, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { product } from './product.mjs';

const root = 'https://updates.test/web/plugins/';
const renderers = device =>
  device.requests.filter(url => url.includes('renderer.js')).length;

const offline = () => {
  throw new TypeError('Failed to fetch');
};

/** A device that runs version 1.0.0 of these plugins. */
async function installed(...ids) {
  const device = createDevice(root);
  for (const plugin of ids) {
    device.publish(plugin, '1.0.0');
  }
  const { host } = await device.start();
  for (const plugin of ids) {
    await host.enable(plugin, true);
  }
  return device;
}

/** IndexedDB refuses every write from now on, until the result is called. */
function fillStorage(device) {
  const { indexedDB } = device.globals;
  device.globals.indexedDB = {
    open(...args) {
      const request = indexedDB.open(...args);
      request.addEventListener('success', () => {
        const { result } = request;
        const transaction = result.transaction.bind(result);
        result.transaction = (stores, mode, ...rest) => {
          if (mode === 'readwrite') {
            throw new DOMException('Full', 'QuotaExceededError');
          }
          return transaction(stores, mode, ...rest);
        };
      });
      return request;
    },
  };
  return () => (device.globals.indexedDB = indexedDB);
}

const state = ({ host }, plugin = id) => {
  const { status, manifest } = host.entries.get(plugin);
  return [manifest.version, status];
};

test('which revision runs follows from the decisions of the user and the server', async () => {
  const { chooseRevision, readDecision, classifyChange, whileUpdateWaits } =
    await loadModule('../src/revisions.ts');
  const [old, next, other] = ['a', 'b', 'c'].map(
    letter => 'sha256:' + letter.repeat(64)
  );
  const base = {
    decision: readDecision(old),
    listed: { approval: next },
    saved: { approval: old },
  };
  const issue = 'Requires AFFiNE >=99';
  // [what is different, the revision that runs, why, the offer, can be kept]
  const table = [
    [{}, 'listed', 'update', undefined, true],
    [{ policy: 'run' }, 'saved', 'waiting', 'update', true],
    [{ hold: old }, 'saved', 'held', 'update', false],
    // The decision to keep something else is out of date.
    [{ hold: other }, 'listed', 'update', undefined, true],
    [{ pin: `${old}:${next}` }, 'saved', 'pinned', 'update', true],
    [{ pin: `${old}:${other}` }, 'listed', 'update', undefined, true],
    [
      { listed: { approval: next, issue } },
      'saved',
      'incompatible',
      'update',
      true,
    ],
    [
      { listed: { approval: next, revoked: true } },
      'saved',
      'incompatible',
      'update',
      true,
    ],
    // Nothing makes a revoked revision run.
    ...[
      {},
      { hold: old },
      { pin: `${old}:${next}` },
      { policy: 'run' },
      { listed: { approval: next, issue } },
    ].map(changes => [
      { saved: { approval: old, revoked: true }, ...changes },
      'listed',
      'revoked',
      undefined,
      false,
    ]),
    // Its files are gone, or the app no longer supports it.
    [{ hold: old, saved: undefined }, 'listed', 'update', undefined, false],
    [
      { hold: old, saved: { approval: old, issue } },
      'listed',
      'update',
      undefined,
      false,
    ],
    [{ decision: readDecision(null) }, 'listed', 'current', undefined, false],
    [{ decision: readDecision(next) }, 'listed', 'current', 'rollback', false],
    [
      {
        decision: readDecision(next),
        saved: { approval: old, revoked: true },
      },
      'listed',
      'current',
      undefined,
      false,
    ],
    [
      {
        decision: readDecision(next),
        listed: { approval: next, revoked: true },
      },
      'listed',
      'revoked',
      'rollback',
      false,
    ],
  ];
  for (const [changes, run, why, offer, canHold] of table) {
    assert.deepEqual(
      { offer: undefined, ...chooseRevision({ ...base, ...changes }) },
      { run, why, offer, canHold },
      JSON.stringify(changes)
    );
  }
  // Switching a plugin off never changes which revision is meant.
  assert.deepEqual(readDecision(`disabled:${old}`), {
    state: 'disabled',
    approval: old,
  });
  assert.deepEqual(readDecision('removed:https://example.test/'), {
    state: 'removed',
  });
  for (const value of [null, undefined, '', 'true', 'disabled:x']) {
    assert.deepEqual(readDecision(value), { state: 'none' });
  }
  assert.equal(whileUpdateWaits, 'pause');
  assert.equal(classifyChange(undefined, '1.0.0'), 'install');
  assert.equal(classifyChange('1.9.0', '1.10.0'), 'upgrade');
  assert.equal(classifyChange('1.10.0', '1.9.0'), 'downgrade');
  assert.equal(classifyChange('1.0.0-beta', '1.0.0'), 'upgrade');
  assert.equal(classifyChange('1.2.0', '1.2.0'), 'rebuild');
});

for (const [name, changes, reason] of [
  [
    'a newer version of the app',
    { engines: { affine: '>=99' } },
    new RegExp(`${product} >=99`),
  ],
  ['another platform', { platforms: ['desktop'] }, /platform/],
  ['another SDK', { sdkVersion: '9.0.0' }, /SDK 9\.0\.0/],
]) {
  test(`an update that needs ${name} leaves the approved version running`, async () => {
    const device = await installed(id);
    device.release(id, '2.0.0', changes);
    const online = await device.start();
    assert.deepEqual(state(online), ['1.0.0', 'configured']);
    const { alternate, updateFrom } = online.host.entries.get(id).source;
    assert.equal(alternate.manifest.version, '2.0.0');
    assert.match(alternate.issue, reason);
    assert.equal(updateFrom, undefined);
    await assert.rejects(online.host.applyChanges([id]), reason);
    device.respond = () => {
      throw new TypeError('Failed to fetch');
    };
    assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
    device.respond = null;
    // The user can still switch it off, and it stays off.
    await (await device.start()).host.enable(id, false);
    assert.deepEqual(state(await device.start()), ['1.0.0', 'disabled']);
    assert.equal(
      device.approved(id),
      `disabled:${device.approval(id, '1.0.0')}`
    );
    // Withdrawing the plugin still stops it.
    await (await device.start()).host.enable(id, true);
    device.withdraw(id);
    assert.equal((await device.start()).host.entries.size, 0);
    // The release that this client can run waits for approval as always.
    device.publish(id, '2.1.0');
    assert.deepEqual(state(await device.start()), ['2.1.0', 'disabled']);
  });
}

test('the user can keep a version whatever the server lists later', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  const paused = await device.start();
  assert.deepEqual(state(paused), ['1.1.0', 'disabled']);
  assert.equal(paused.host.entries.get(id).source.keep.version, '1.0.0');
  await paused.host.keepVersion(id);
  assert.equal(paused.host.reloadNeeded, true);
  assert.equal(device.approved(id), device.approval(id, '1.0.0'));
  for (const version of ['1.1.0', '1.2.0']) {
    device.publish(id, version);
    const { host } = await device.start();
    const { source } = host.entries.get(id);
    assert.deepEqual(state({ host }), ['1.0.0', 'configured']);
    assert.equal(source.why, 'held');
    assert.equal(source.alternate.manifest.version, version);
  }
  device.respond = () => {
    throw new TypeError('Failed to fetch');
  };
  const offline = await device.start();
  assert.deepEqual(state(offline), ['1.0.0', 'configured']);
  device.respond = null;
  // None of the other versions was loaded for this.
  assert.equal(renderers(device), 1);
  const { host } = await device.start();
  await host.applyChanges([id]);
  assert.equal(host.reloadNeeded, true);
  const updated = await device.start();
  assert.deepEqual(state(updated), ['1.2.0', 'configured']);
  assert.equal(
    updated.host.entries.get(id).source.alternate.manifest.version,
    '1.0.0'
  );
  // The decision to keep the old version ended with the update.
  device.publish(id, '1.3.0');
  assert.deepEqual(state(await device.start()), ['1.3.0', 'disabled']);
});

test('a version is no longer kept once the server withdraws the plugin', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  await (await device.start()).host.keepVersion(id);
  device.withdraw(id);
  assert.equal((await device.start()).host.entries.size, 0);
  device.publish(id, '1.2.0');
  assert.deepEqual(state(await device.start()), ['1.2.0', 'disabled']);
});

test('a plugin that was rolled back can stay on that version', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  await (await device.start()).host.enable(id, true);
  await (await device.start()).host.changeRevision(id);
  const { host } = await device.start();
  assert.equal(host.entries.get(id).source.why, 'pinned');
  await host.keepVersion(id);
  assert.equal(host.reloadNeeded, false);
  device.publish(id, '1.2.0');
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
});

for (const incompatible of [false, true])
  test(`a plugin whose ${incompatible ? 'incompatible ' : ''}update waits can be disabled and removed without its new code`, async () => {
    const device = await installed(id);
    const { host: first } = await device.start();
    first.entries.get(id).validate = undefined;
    first.save(id, { color: 'red' });
    device.release(id, '1.1.0', incompatible ? { platforms: ['desktop'] } : {});
    const loaded = renderers(device);
    let { host } = await device.start();
    await host.enable(id, false);
    // The decision is about the approved version, not the one that is offered.
    assert.equal(
      device.approved(id),
      `disabled:${device.approval(id, '1.0.0')}`
    );
    ({ host } = await device.start());
    assert.equal(host.entries.get(id).status, 'disabled');
    await host.removeCatalogPlugin(id);
    assert.equal(device.approved(id), `removed:${root}${id}/`);
    const { localStorage } = device.globals;
    assert.equal(
      localStorage.getItem(`extensions:alice:plugin:${id}:device`),
      null
    );
    assert.equal(renderers(device), loaded);
    ({ host } = await device.start());
    assert.equal(host.entries.get(id).source.removed, true);
    await assert.rejects(host.removeCatalogPlugin(id), /not installed/);
  });

test('a failed plugin can be disabled without losing its data', async () => {
  const device = await installed(id);
  const start = await device.open();
  const { host } = await start();
  host.save(id, { color: 'red' });
  host.fail(host.entries.get(id), new Error('Broken'), 'activate');
  assert.equal(host.entries.get(id).status, 'failed');
  await host.enable(id, false);
  const loaded = renderers(device);
  const next = await device.start();
  assert.deepEqual(state(next), ['1.0.0', 'disabled']);
  assert.equal(next.host.entries.get(id).source.installed, true);
  assert.deepEqual(next.host.settings(id), { color: 'red' });
  assert.equal(renderers(device), loaded);
});

test('a withdrawn plugin is listed, never runs, and can be removed', async () => {
  const device = await installed(id, dependencyId);
  await (await device.start()).host.save(id, { color: 'red' });
  device.withdraw(id);
  const loaded = renderers(device);
  let { host } = await device.start();
  assert.deepEqual([...host.withdrawn.keys()], [id]);
  assert.equal(host.withdrawn.get(id).manifest.version, '1.0.0');
  assert.equal(host.entries.has(id), false);
  await assert.rejects(host.enable(id, true), /Unknown plugin/);
  // Offline, the last answer of the server still counts.
  device.respond = () => {
    throw new TypeError('Failed to fetch');
  };
  assert.deepEqual([...(await device.start()).host.withdrawn.keys()], [id]);
  device.respond = null;
  ({ host } = await device.start());
  await host.removeCatalogPlugin(id);
  assert.equal(host.withdrawn.size, 0);
  assert.equal(device.approved(id), `removed:${root}${id}/`);
  assert.equal(
    device.globals.localStorage.getItem(`extensions:alice:plugin:${id}:device`),
    null
  );
  assert.equal((await device.start()).host.withdrawn.size, 0);
  assert.equal(renderers(device), loaded);
  assert.equal(device.approved(dependencyId).startsWith('sha256:'), true);
});

for (const status of [404, 410])
  test(`installed plugins can be removed after the whole catalog is gone (${status})`, async () => {
    const device = await installed(id, dependencyId);
    const running = await device.start();
    device.respond = url =>
      url.endsWith('/index.json') ? new Response(null, { status }) : null;
    await running.host.checkForUpdates();
    assert.deepEqual([...running.host.unlisted], [id, dependencyId]);
    const loaded = renderers(device);
    const { host } = await device.start();
    assert.equal(host.entries.size, 0);
    assert.deepEqual(
      [...host.withdrawn.keys()].sort(),
      [id, dependencyId].sort()
    );
    await host.removeCatalogPlugin(id);
    assert.match(device.approved(id), /^removed:/);
    device.respond = () => {
      throw new TypeError('Failed to fetch');
    };
    assert.deepEqual(
      [...(await device.start()).host.withdrawn.keys()],
      [dependencyId]
    );
    assert.equal(renderers(device), loaded);
    // The approval still counts when the same catalog is back.
    device.respond = null;
    const back = await device.start();
    assert.deepEqual(state(back, dependencyId), ['1.0.0', 'configured']);
    assert.equal(back.host.withdrawn.size, 0);
  });

for (const [why, choose] of [
  ['held', device => device.start().then(({ host }) => host.keepVersion(id))],
  [
    'pinned',
    async device => {
      await (await device.start()).host.applyChanges([id]);
      await (await device.start()).host.changeRevision(id);
    },
  ],
])
  test(`a version that is ${why} still is when a missing catalog returns`, async () => {
    const device = await installed(id);
    device.publish(id, '1.1.0');
    await choose(device);
    const check = async () => {
      const { host } = await device.start();
      assert.deepEqual(state({ host }), ['1.0.0', 'configured']);
      assert.equal(host.entries.get(id).source.why, why);
    };
    await check();
    // A proxy answers while the server behind it restarts.
    const missing = url =>
      url.endsWith('/index.json') ? new Response(null, { status: 404 }) : null;
    for (const respond of [missing, offline]) {
      device.respond = respond;
      const { host } = await device.start();
      assert.deepEqual([...host.withdrawn.keys()], [id]);
    }
    device.respond = null;
    await check();
  });

test('a plugin of another server is not shown as withdrawn', async () => {
  const device = await installed(id);
  device.select('https://other.test/plugins/');
  const { host } = await device.start();
  // Both servers offer the same plugins here.
  device.withdraw(id);
  assert.equal((await device.start()).host.withdrawn.size, 0);
  assert.equal(host.withdrawn.size, 0);
  device.select(root);
  device.publish(id, '1.0.0');
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
});

for (const [by, hash] of [
  ['its approval', device => device.approval(id, '1.0.0')],
  [
    'the hash of its renderer',
    async () => {
      const { createHash } = await import('node:crypto');
      return createHash('sha256')
        .update(`export const version = '1.0.0'`)
        .digest('hex');
    },
  ],
])
  test(`a version that the server revokes by ${by} never runs again`, async () => {
    const device = await installed(id);
    device.publish(id, '1.1.0');
    await (await device.start()).host.keepVersion(id);
    const running = await device.start();
    assert.deepEqual(state(running), ['1.0.0', 'configured']);
    device.revoked.set(id, [await hash(device)]);
    // A window that is open stops it as soon as it asks.
    await running.host.checkForUpdates();
    assert.equal(running.host.entries.get(id).status, 'pending reload');
    assert.match(running.host.entries.get(id).reason, /unsafe/);
    device.respond = () => {
      throw new TypeError('Failed to fetch');
    };
    // The saved catalog is from before that.
    assert.deepEqual(state(await device.start()), ['1.1.0', 'disabled']);
    device.respond = null;
    const { host } = await device.start();
    const { source } = host.entries.get(id);
    assert.equal(source.why, 'revoked');
    assert.equal(source.keep, undefined);
    await assert.rejects(host.keepVersion(id));
    await host.enable(id, true);
    const updated = await device.start();
    assert.deepEqual(state(updated), ['1.1.0', 'configured']);
    // It is not offered as a rollback either.
    assert.equal(updated.host.entries.get(id).source.alternate, undefined);
  });

const withoutManifest = url =>
  url.includes('/affine-plugin.json')
    ? new Response(null, { status: 404 })
    : null;

for (const seenBy of ['a start', 'an open window'])
  test(`a revocation seen by ${seenBy} counts offline although the new manifest is missing`, async () => {
    const device = await installed(id);
    const running = await device.start();
    device.publish(id, '1.1.0');
    device.revoked.set(id, [device.approval(id, '1.0.0')]);
    device.respond = withoutManifest;
    if (seenBy === 'an open window') {
      await running.host.checkForUpdates();
      assert.equal(running.host.entries.get(id).status, 'pending reload');
    }
    assert.deepEqual(state(await device.start()), ['1.0.0', 'disabled']);
    for (let start = 0; start < 2; start++) {
      device.respond = offline;
      assert.deepEqual(state(await device.start()), ['1.0.0', 'disabled']);
    }
    // The server can also take it back.
    device.revoked.delete(id);
    device.respond = withoutManifest;
    assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
    device.respond = offline;
    assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
  });

test('a revocation counts offline although the catalog could not be saved', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  fillStorage(device);
  assert.equal(state(await device.start())[1], 'disabled');
  device.respond = offline;
  assert.deepEqual(state(await device.start()), ['1.0.0', 'disabled']);
});

const answerIndex = answer => url =>
  url.endsWith('/index.json') ? answer() : null;

for (const [how, answer] of [
  ['removes', () => Response.json([])],
  [
    'switches off and revokes',
    device =>
      Response.json([
        { id, enabled: false, revoked: [device.approval(id, '1.0.0')] },
      ]),
  ],
  ['loses with its catalog (404)', () => new Response(null, { status: 404 })],
  ['loses with its catalog (410)', () => new Response(null, { status: 410 })],
])
  test(`a plugin that the server ${how} stays off offline although that could not be saved`, async () => {
    const device = await installed(id);
    device.publish(id, '1.1.0');
    await (await device.start()).host.keepVersion(id);
    assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
    const free = fillStorage(device);
    const withdrawn = answerIndex(() => answer(device));
    for (const respond of [withdrawn, offline, offline]) {
      device.respond = respond;
      const { host } = await device.start();
      assert.deepEqual([...host.withdrawn.keys()], [id]);
      assert.equal(host.entries.size, 0);
    }
    // The server lists it again, and that answer counts offline too.
    device.respond = null;
    const back = await device.start();
    assert.equal(back.host.withdrawn.size, 0);
    // Only a catalog that is gone as a whole leaves the user's choice alone.
    const expected = how.startsWith('loses')
      ? ['1.0.0', 'configured']
      : ['1.1.0', 'disabled'];
    assert.deepEqual(state(back), expected);
    device.respond = offline;
    assert.deepEqual(state(await device.start()), expected);
    free();
  });

test('a plugin that an open window finds withdrawn stays off offline', async () => {
  const device = await installed(id, dependencyId);
  const { host } = await device.start();
  device.respond = answerIndex(() => Response.json([]));
  await host.checkForUpdates();
  device.respond = offline;
  const next = await device.start();
  assert.deepEqual([...next.host.withdrawn.keys()], [id, dependencyId]);
  assert.equal(next.host.entries.size, 0);
  // The server can also take it back.
  device.respond = null;
  await host.checkForUpdates();
  device.respond = offline;
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
});

test('a web page instead of the catalog withdraws nothing', async () => {
  const device = await installed(id, dependencyId);
  const { host } = await device.start();
  const page = answerIndex(
    () => new Response('<html>', { headers: { 'content-type': 'text/html' } })
  );
  const down = answerIndex(() => new Response(null, { status: 503 }));
  device.respond = page;
  await assert.rejects(host.checkForUpdates(), /unexpected text\/html/);
  assert.equal(host.unlisted.size, 0);
  for (const respond of [page, down, offline]) {
    device.respond = respond;
    const next = await device.start();
    assert.equal(next.host.withdrawn.size, 0);
    assert.deepEqual(state(next), ['1.0.0', 'configured']);
    assert.deepEqual(state(next, dependencyId), ['1.0.0', 'configured']);
  }
});

test('a window that started without a withdrawn plugin sees it listed again', async () => {
  const device = await installed(id);
  const { host } = await device.start();
  const missing = answerIndex(() => new Response(null, { status: 404 }));
  device.respond = missing;
  await host.checkForUpdates();
  const startOffline = async () => {
    device.respond = offline;
    return device.start();
  };
  const window = await startOffline();
  assert.deepEqual([...window.host.withdrawn.keys()], [id]);
  const check = respond => {
    device.respond = respond;
    return window.host.checkForUpdates();
  };
  await check(null);
  assert.deepEqual(state(await startOffline()), ['1.0.0', 'configured']);
  // The same window also sees it go again.
  await check(missing);
  assert.deepEqual([...(await startOffline()).host.withdrawn.keys()], [id]);
  // It is back, but the approved version is revoked now.
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  await check(null);
  assert.deepEqual(state(await startOffline()), ['1.0.0', 'disabled']);
});

test('a plugin that one server withdrew still runs from another', async () => {
  const other = 'https://other.test/plugins/';
  const device = await installed(id);
  device.select(other);
  await (await device.start()).host.enable(id, true);
  await device.start();
  device.select(root);
  await (await device.start()).host.enable(id, true);
  fillStorage(device);
  device.respond = answerIndex(() => Response.json([]));
  await device.start();
  device.respond = offline;
  assert.equal((await device.start()).host.entries.size, 0);
  device.select(other);
  assert.equal((await device.start()).host.entries.has(id), true);
});

test('a version that was revoked is not offered as a rollback, also offline', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  await (await device.start()).host.applyChanges([id]);
  const running = await device.start();
  const { source } = running.host.entries.get(id);
  assert.equal(source.alternate.action, 'Roll back');
  device.publish(id, '1.2.0');
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  device.respond = withoutManifest;
  // The window that is open runs another version, which goes on.
  await running.host.checkForUpdates();
  assert.equal(running.host.entries.get(id).status, 'configured');
  assert.match(source.alternate.issue, /withdrew/);
  await assert.rejects(running.host.changeRevision(id), /withdrew/);
  device.respond = offline;
  let next = await device.start();
  assert.deepEqual(state(next), ['1.1.0', 'configured']);
  assert.equal(next.host.entries.get(id).source.alternate, undefined);
  device.respond = withoutManifest;
  await device.start();
  device.respond = offline;
  next = await device.start();
  assert.deepEqual(state(next), ['1.1.0', 'configured']);
  assert.equal(next.host.entries.get(id).source.alternate, undefined);
});

for (const kept of [false, true])
  test(`an open window stops offering to keep a version that was revoked${kept ? ' after the user kept it' : ''}`, async () => {
    const device = await installed(id);
    device.publish(id, '1.1.0');
    const { host } = await device.start();
    const { source } = host.entries.get(id);
    assert.equal(source.keep.version, '1.0.0');
    if (kept) {
      await host.keepVersion(id);
    }
    device.revoked.set(id, [device.approval(id, '1.0.0')]);
    await host.checkForUpdates();
    if (!kept) {
      assert.equal(source.keep, undefined);
      assert.equal(source.why, 'revoked');
      await assert.rejects(host.keepVersion(id), /Reload/);
    }
    device.respond = offline;
    const next = await device.start();
    assert.deepEqual(state(next), ['1.1.0', 'disabled']);
    assert.equal(next.host.entries.get(id).source.why, 'revoked');
    assert.equal(next.host.entries.get(id).source.keep, undefined);
  });

test('a version that is revoked while the user keeps it is not kept', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  const { host } = await device.start();
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  // The answer arrives while the session is confirmed.
  device.session = async () => {
    device.session = null;
    await host.checkForUpdates();
  };
  await assert.rejects(host.keepVersion(id), /Reload/);
  const key = `extensions:alice:hold:${id}`;
  assert.equal(device.globals.localStorage.getItem(key), null);
});

test('an update that is revoked before the reload does not run offline', async () => {
  const device = await installed(id);
  device.publish(id, '1.1.0');
  await (await device.start()).host.keepVersion(id);
  const { host } = await device.start();
  await host.applyChanges([id]);
  assert.equal(device.approved(id), device.approval(id, '1.1.0'));
  device.revoked.set(id, [device.approval(id, '1.1.0')]);
  await host.checkForUpdates();
  // The version that runs is another one, which goes on until the reload.
  assert.deepEqual(state({ host }), ['1.0.0', 'configured']);
  device.respond = offline;
  assert.deepEqual(state(await device.start()), ['1.1.0', 'disabled']);
  // The server can also take it back.
  device.revoked.delete(id);
  device.respond = null;
  assert.deepEqual(state(await device.start()), ['1.1.0', 'configured']);
  device.respond = offline;
  assert.deepEqual(state(await device.start()), ['1.1.0', 'configured']);
});

test('a version that is revoked before it was installed cannot be installed', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const { host } = await device.start();
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  // The answer arrives while the session is confirmed.
  device.session = async () => {
    device.session = null;
    await host.checkForUpdates();
  };
  await assert.rejects(host.enable(id, true), /unsafe/);
  await assert.rejects(host.applyChanges([id]), /unsafe/);
  assert.equal(device.approved(id), null);
});

test('a revoked version that the server still lists cannot be enabled', async () => {
  const device = await installed(id);
  device.revoked.set(id, [device.approval(id, '1.0.0')]);
  const { host } = await device.start();
  const entry = host.entries.get(id);
  assert.equal(entry.status, 'disabled');
  assert.equal(entry.source.installed, true);
  assert.match(entry.reason, /unsafe/);
  await assert.rejects(host.enable(id, true), /unsafe/);
  await assert.rejects(host.applyChanges([id]), /unsafe/);
  await host.removeCatalogPlugin(id);
  assert.match(device.approved(id), /^removed:/);
});

test('an open window finds new versions without reading any plugin file', async () => {
  const device = await installed(id, dependencyId);
  const { host } = await device.start();
  await host.checkForUpdates();
  assert.equal(host.published.size, 0);
  device.publish(id, '1.1.0');
  device.withdraw(dependencyId);
  device.requests.length = 0;
  await host.checkForUpdates();
  assert.deepEqual(device.requests, [root + 'index.json']);
  assert.deepEqual([...host.published.keys()], [id]);
  assert.deepEqual([...host.unlisted], [dependencyId]);
  assert.deepEqual(state({ host }), ['1.0.0', 'configured']);
  // The check saved nothing, so an offline start is what it was.
  device.respond = () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(host.checkForUpdates());
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
});

const consumer = range => ({ dependencies: { [dependencyId]: range } });

test('a paused provider is named to its dependents', async () => {
  const device = createDevice(root);
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', consumer('^1.0.0'));
  await (await device.start()).host.applyChanges([id, dependencyId]);
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
  const approved = device.approved(id);
  device.publish(dependencyId, '1.1.0');
  let { host } = await device.start();
  assert.match(
    host.entries.get(id).reason,
    new RegExp(`decision about ${dependencyId}.* 1\\.1\\.0`)
  );
  assert.equal(device.approved(id), approved);
  await host.keepVersion(dependencyId);
  ({ host } = await device.start());
  assert.equal(host.entries.get(id).status, 'configured');
  assert.equal(host.entries.get(dependencyId).manifest.version, '1.0.0');
});

test('one change installs a plugin with what it requires, without a reload', async () => {
  const device = createDevice(root);
  device.release(id, '1.0.0', consumer('^1.0.0'));
  device.publish(dependencyId, '1.0.0');
  const { host } = await device.start();
  const proposed = host.proposeChanges([id]);
  assert.deepEqual(
    proposed.map(({ id, because }) => [id, because]),
    [
      [id, 'chosen'],
      [dependencyId, 'required'],
    ]
  );
  // Leaving out the dependency is not possible, and approves nothing.
  await assert.rejects(host.applyChanges([id]), /first/);
  assert.equal(device.approved(id), null);
  await host.applyChanges(proposed);
  assert.equal(host.reloadNeeded, false);
  for (const plugin of [id, dependencyId]) {
    assert.equal(host.entries.get(plugin).status, 'configured');
    assert.match(device.approved(plugin), /^sha256:/);
  }
  assert.deepEqual(state(await device.start()), ['1.0.0', 'configured']);
});

test('a plugin can be offered exactly if its requirements can be met', async () => {
  const device = createDevice(root);
  device.release(id, '1.0.0', consumer('^1.0.0'));
  let { host } = await device.start();
  assert.equal(host.canChange(id), false);
  await assert.rejects(host.applyChanges([id]), {
    code: 'unavailable',
    message: new RegExp(`Requires ${dependencyId}@.*unavailable`),
  });
  device.publish(dependencyId, '2.0.0');
  ({ host } = await device.start());
  assert.equal(host.canChange(id), false);
  await assert.rejects(host.applyChanges([id]), /found 2\.0\.0/);
  device.publish(dependencyId, '1.0.0');
  ({ host } = await device.start());
  assert(host.enableIssues().has(id));
  assert.equal(host.canChange(id), true);
});

test('several updates are saved together, or not at all', async () => {
  const device = await installed(id, dependencyId);
  const before = [id, dependencyId].map(device.approved);
  device.publish(id, '1.1.0');
  device.publish(dependencyId, '1.1.0');
  const { host } = await device.start();
  device.respond = url =>
    url.includes('renderer.js') && url.includes(dependencyId)
      ? new Response('corrupt')
      : null;
  await assert.rejects(host.applyChanges([id, dependencyId]), dependencyId);
  assert.deepEqual([id, dependencyId].map(device.approved), before);
  device.respond = null;
  // Storage refuses the second approval.
  const { localStorage } = device.globals;
  const { setItem } = localStorage;
  localStorage.setItem = (key, value) => {
    if (key.endsWith(`enabled:${dependencyId}`) && value !== before[1]) {
      throw new DOMException('Full', 'QuotaExceededError');
    }
    setItem(key, value);
  };
  await assert.rejects(host.applyChanges([id, dependencyId]), {
    code: 'quota',
  });
  assert.deepEqual([id, dependencyId].map(device.approved), before);
  localStorage.setItem = setItem;
  const controller = new AbortController();
  controller.abort(new Error('Cancelled'));
  await assert.rejects(
    host.applyChanges([id, dependencyId], { signal: controller.signal }),
    /Cancelled/
  );
  assert.deepEqual([id, dependencyId].map(device.approved), before);
  await host.applyChanges([id, dependencyId]);
  // One reload runs them all. Neither has started its new code yet.
  assert.equal(host.reloadNeeded, true);
  assert.equal(host.entries.get(id).plugin, undefined);
  const next = await device.start();
  assert.deepEqual(state(next), ['1.1.0', 'configured']);
  assert.deepEqual(state(next, dependencyId), ['1.1.0', 'configured']);
});

test('an update does not turn on what the user has turned off', async () => {
  const device = await installed(id);
  await (await device.start()).host.enable(id, false);
  device.publish(id, '1.1.0');
  await (await device.start()).host.applyChanges([id]);
  const next = await device.start();
  assert.deepEqual(state(next), ['1.1.0', 'disabled']);
  assert.equal(next.host.entries.get(id).source.installed, true);
});

test('the review of an update names the plugins that it breaks', async () => {
  const device = createDevice(root);
  const last = 'org.example.last';
  device.publish(dependencyId, '2.0.0');
  device.release(id, '1.0.0', consumer('^2.0.0'));
  device.release(last, '1.0.0', { dependencies: { [id]: '^1.0.0' } });
  await (await device.start()).host.applyChanges([last, id, dependencyId]);
  device.publish(dependencyId, '3.0.0');
  let { host } = await device.start();
  let { broken, issues } = host.checkChanges([dependencyId]);
  assert.deepEqual(issues, []);
  assert.deepEqual(
    broken.map(({ entry, range, provider }) => [
      entry.manifest.id,
      range,
      provider.version,
    ]),
    [
      [id, '^2.0.0', '3.0.0'],
      [last, '^1.0.0', '1.0.0'],
    ]
  );
  await host.applyChanges([dependencyId]);
  ({ host } = await device.start());
  assert.match(host.enableIssues().get(id), /\^2\.0\.0: found 3\.0\.0/);
  // The update of the dependent is offered in the same review.
  device.publish(dependencyId, '3.1.0');
  device.release(id, '1.1.0', consumer('^3.0.0'));
  ({ host } = await device.start());
  assert.deepEqual(
    host.proposeChanges([dependencyId]).map(item => item.because),
    ['chosen', 'dependent']
  );
  ({ broken, issues } = host.checkChanges([dependencyId, id]));
  assert.deepEqual([broken, issues], [[], []]);
});

test('a provider offers to restore only what it took along', async () => {
  const device = createDevice(root);
  const own = 'org.example.own';
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', consumer('^1.0.0'));
  device.release(own, '1.0.0', consumer('^1.0.0'));
  let { host } = await device.start();
  await host.applyChanges([id, own, dependencyId]);
  await host.enable(own, false);
  await host.enable(dependencyId, false);
  assert.equal(host.entries.get(id).status, 'disabled');
  ({ host } = await device.start());
  const proposed = host.proposeChanges([
    { id: dependencyId, update: false, enable: true },
  ]);
  assert.deepEqual(
    proposed.map(item => [item.id, item.because]),
    [
      [dependencyId, 'chosen'],
      [id, 'restored'],
    ]
  );
  await host.applyChanges(proposed);
  assert.deepEqual(
    [dependencyId, id, own].map(key => host.entries.get(key).status),
    ['configured', 'configured', 'disabled']
  );
  // Turned off by the user afterwards, it is no longer offered.
  await host.enable(id, false);
  await host.enable(dependencyId, false);
  assert.equal(
    host.proposeChanges([{ id: dependencyId, update: false, enable: true }])
      .length,
    1
  );
});

const plan = proposed =>
  Object.fromEntries(
    proposed.map(({ id, update, enable, optional }) => [
      id,
      { update, enable, optional: !!optional },
    ])
  );

test('an update of a plugin that stays off does not turn on what it requires', async () => {
  const device = createDevice(root);
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', consumer('^1.0.0'));
  let { host } = await device.start();
  await host.applyChanges([id, dependencyId]);
  await host.enable(dependencyId, false);
  device.release(id, '1.1.0', consumer('^1.0.0'));
  ({ host } = await device.start());
  const staysOff = { update: true, enable: false, optional: false };
  assert.deepEqual(plan(host.proposeChanges([id])), { [id]: staysOff });
  // The same for updates of both, in either order.
  device.publish(dependencyId, '1.1.0');
  ({ host } = await device.start());
  const both = { [id]: staysOff, [dependencyId]: staysOff };
  assert.deepEqual(plan(host.proposeChanges([id, dependencyId])), both);
  assert.deepEqual(plan(host.proposeChanges([dependencyId, id])), both);
  await host.applyChanges(host.proposeChanges([id, dependencyId]));
  const next = await device.start();
  assert.deepEqual(state(next), ['1.1.0', 'disabled']);
  assert.deepEqual(state(next, dependencyId), ['1.1.0', 'disabled']);
  // Turning the dependent on still needs its provider.
  assert.deepEqual(plan(next.host.proposeChanges([id])), {
    [id]: { update: false, enable: true, optional: false },
    [dependencyId]: { update: false, enable: true, optional: false },
  });
});

test('a plugin that has to run is turned on whatever the order of the changes', async () => {
  const device = await installed(dependencyId);
  await (await device.start()).host.enable(dependencyId, false);
  device.publish(dependencyId, '1.1.0');
  device.release(id, '1.0.0', consumer('^1.0.0'));
  const { host } = await device.start();
  const both = {
    [id]: { update: false, enable: true, optional: false },
    [dependencyId]: { update: true, enable: true, optional: false },
  };
  assert.deepEqual(plan(host.proposeChanges([id, dependencyId])), both);
  assert.deepEqual(plan(host.proposeChanges([dependencyId, id])), both);
});

test('what only an optional dependent needs is optional too', async () => {
  const device = createDevice(root);
  const extra = 'org.example.extra';
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', consumer('^1.0.0'));
  await (await device.start()).host.applyChanges([id, dependencyId]);
  device.publish(dependencyId, '1.1.0');
  device.publish(extra, '1.0.0');
  device.release(id, '1.1.0', {
    dependencies: { [dependencyId]: '^1.1.0', [extra]: '^1.0.0' },
  });
  const { host } = await device.start();
  const proposed = host.proposeChanges([dependencyId]);
  assert.deepEqual(plan(proposed), {
    [dependencyId]: { update: true, enable: true, optional: false },
    [id]: { update: true, enable: true, optional: true },
    [extra]: { update: false, enable: true, optional: true },
  });
  // What the user asked for itself is not optional.
  const chosen = plan(host.proposeChanges([dependencyId, id]));
  assert(Object.values(chosen).every(({ optional }) => !optional));
  await host.applyChanges(proposed.filter(({ optional }) => !optional));
  assert.equal(device.approved(extra), null);
});

test('restoring a dependent does not turn on what the user turned off separately', async () => {
  const device = createDevice(root);
  const other = 'org.example.other';
  const last = 'org.example.last';
  const required = range => ({ update: false, enable: true, optional: range });
  device.publish(dependencyId, '1.0.0');
  device.publish(other, '1.0.0');
  // Listed before what it requires.
  device.release(last, '1.0.0', { dependencies: { [id]: '^1.0.0' } });
  device.release(id, '1.0.0', {
    dependencies: { [dependencyId]: '^1.0.0', [other]: '^1.0.0' },
  });
  let { host } = await device.start();
  await host.applyChanges([last, id, other, dependencyId]);
  await host.enable(dependencyId, false);
  const change = { id: dependencyId, update: false, enable: true };
  ({ host } = await device.start());
  assert.deepEqual(plan(host.proposeChanges([change])), {
    [dependencyId]: required(false),
    [id]: required(false),
    [last]: required(false),
  });
  await host.enable(other, false);
  assert.deepEqual(plan(host.proposeChanges([change])), {
    [dependencyId]: required(false),
    [id]: required(true),
    [last]: required(true),
    [other]: required(true),
  });
  // The provider alone can still be turned on.
  assert.equal(host.canChange(change), true);
});
