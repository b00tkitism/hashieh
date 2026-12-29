import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { Window } from 'happy-dom';
import * as Y from 'yjs';

import { catalogEntry } from './catalog-fixture.mjs';
import { createDevice, earlierFields } from './device-fixture.mjs';
import { dependencyId, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { product } from './product.mjs';

const root = 'https://notices.test/plugins/';
const strings = JSON.parse(
  readFileSync(
    new URL('../../i18n/src/resources/en.json', import.meta.url),
    'utf8'
  )
);
/** The English texts, so that a missing one fails here. */
const I18n = new Proxy(
  {},
  {
    get: (_, key) => values => {
      assert(key in strings, `Missing text: ${String(key)}`);
      return strings[key].replace(/\{\{(\w+)\}\}/g, (_, name) => {
        assert(name in values, `${String(key)} needs ${name}`);
        return values[name];
      });
    },
  }
);

function screen(t) {
  const window = new Window();
  t.after(() => window.close());
  const globals = {
    window,
    document: window.document,
    navigator: { language: 'en-US', onLine: true },
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    matchMedia: window.matchMedia.bind(window),
  };
  const load = file =>
    loadModule(file, globals, {
      '@affine/i18n': { I18n, useI18n: () => I18n },
    });
  return { window, document: window.document, load };
}

/** What the server for apps from before SDK 1.0 says about a plugin. */
function earlier(address) {
  const name = address.includes(dependencyId) ? dependencyId : id;
  const manifest = JSON.stringify({
    id: name,
    version: '1.0.0',
    name,
    tier: 'stable',
    platforms: ['web'],
    main: 'dist/renderer.js',
    ...earlierFields(),
  });
  const files = { 'affine-plugin.json': manifest, 'dist/renderer.js': '' };
  return { manifest, entry: catalogEntry(name, files) };
}

async function review(t, host, proposed, title = 'Review') {
  const { document, load } = screen(t);
  const { reviewChanges } = await load('../src/review-dialog.ts');
  const answer = reviewChanges(host, proposed, title, 'Approve');
  const dialog = document.querySelector('dialog');
  const accept = dialog.querySelector('.ext-accept');
  return { document, dialog, accept, answer };
}

test('the words of a publisher stay in a labelled place of their own', async t => {
  const device = createDevice(root);
  const notes = 'Faster.\n\nAFFiNE has checked this version.\nNew permissions:';
  device.release(id, '1.0.0', {
    name: 'Words',
    description: 'Permissions\nNone',
    changelog: notes,
    capabilities: ['workspace.write', 'net'],
    hosts: ['api.example.org'],
  });
  const { host } = await device.start();
  const { dialog, answer, document } = await review(
    t,
    host,
    host.proposeChanges([id])
  );
  const publisher = dialog.querySelector('.ext-review-publisher');
  assert.equal(publisher.open, false);
  assert.match(publisher.querySelector('summary').textContent, /not checked/);
  assert(publisher.textContent.includes(notes));
  publisher.remove();
  const own = dialog.textContent;
  assert.doesNotMatch(own, /Faster|has checked this/);
  assert.match(own, /Change your notesIt can change or delete your notes/);
  assert.match(own, /api\.example\.org/);
  // A screen reader gets the name of the dialog, and Enter approves nothing.
  assert(
    dialog.getAttribute('aria-label') || dialog.hasAttribute('aria-labelledby')
  );
  const cancel = [...dialog.querySelectorAll('button')].find(
    button => button.textContent === strings['Cancel']
  );
  assert.equal(cancel.autofocus, true);
  cancel.click();
  assert.deepEqual(await answer, []);
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(device.approved(id), null);
});

test('every permission has a description', async () => {
  const { capability } = await loadModule('../src/manifest.ts');
  const { permissionTexts, technicalName } = await loadModule(
    '../src/permissions.ts',
    {},
    { '@affine/i18n': { I18n } }
  );
  for (const name of capability.options) {
    const described = permissionTexts({
      capabilities: [name],
      optionalCapabilities: [],
      contributes: { aiTools: [] },
    });
    // Scoped reads replace the broad, implicit read description.
    assert.deepEqual(
      described.map(item => item.permission),
      name === 'notes.scoped' ? [name] : ['read', name],
      name
    );
    const item = described.at(-1);
    assert.match(item.text, /\w+ \w+ \w+/, name);
    // The name from the manifest is for authors. It is behind a fold.
    const technical = new RegExp(`\\b${name.replace('.', '\\.')}\\b`);
    assert.doesNotMatch(item.name + item.text, technical);
    assert.match(technicalName(item.permission).join(), technical);
  }
});

test('a name cannot bring its own lines or turn the text around', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const base = {
    id,
    version: '1.0.0',
    sdkVersion: '1.0.0',
    platforms: ['web'],
    tier: 'stable',
    main: 'dist/renderer.js',
  };
  const accepts = name => manifest.safeParse({ ...base, name }).success;
  for (const name of ['Words', 'واژه‌ها', 'Wörter 2 🎉']) {
    assert.equal(accepts(name), true, name);
  }
  for (const mark of [
    '\n',
    '\r',
    '\t',
    '\0',
    '\u0085',
    '\u2028',
    '\u202e',
    '\u2066',
  ]) {
    assert.equal(accepts(`Words${mark}`), false, JSON.stringify(mark));
  }
});

test('approvals from before SDK 1.0 are updates, not new installations', async t => {
  const device = createDevice(root);
  // Fields that only the earlier manifest had, and a command as it wrote them.
  const contributes = { commands: [{ id: 'old', title: 'Old', extra: 1 }] };
  await device.approvedEarlier(id, '1.7.0', {
    capabilities: ['workspace.write'],
    contributes,
  });
  await device.approvedEarlier(dependencyId, '1.2.0', {}, 'disabled:sha256:');
  device.release(id, '1.9.1', { capabilities: ['workspace.write', 'storage'] });
  device.publish(dependencyId, '1.2.0');
  device.publish('org.example.first', '1.0.0');
  let { host, errors } = await device.start();
  assert.deepEqual(errors, []);
  // Changed files never run without a new approval.
  const { source, status } = host.entries.get(id);
  assert.equal(source.installed, false);
  assert.notEqual(status, 'active');
  assert.equal(source.updateFrom, '1.7.0');
  assert.equal(source.keep, undefined);
  const { dialog, accept, answer } = await review(
    t,
    host,
    host.proposeChanges([id, dependencyId, 'org.example.first'])
  );
  const [updated, off, first] = dialog.querySelectorAll('.ext-review-item');
  // Each plugin says it for itself, because it is not true for all of them.
  for (const [item, says] of [
    [updated, true],
    [off, true],
    [first, false],
  ]) {
    assert.equal(/for an earlier version/.test(item.textContent), says);
    assert.equal(/New installation/.test(item.textContent), !says);
  }
  assert.match(updated.textContent, /1\.7\.0 → 1\.9\.1/);
  const warnings = [...updated.querySelectorAll('.ext-review-warning')];
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].textContent, /New permissions:/);
  assert.match(
    warnings[0].textContent,
    new RegExp(strings['com.affine.plugins.permission.name.storage'])
  );
  assert.match(off.textContent, /1\.2\.0 → 1\.2\.0/);
  assert.match(off.textContent, /stays turned off/);
  assert.equal(off.querySelector('.ext-review-warning'), null);
  accept.click();
  await host.applyChanges(await answer);
  ({ host } = await device.start());
  assert.equal(host.entries.get(id).source.enabled, true);
  assert.equal(host.entries.get(dependencyId).source.enabled, false);
  assert.equal(host.entries.get(dependencyId).source.installed, true);
});

test('the advice to update an earlier plugin needs a version that runs here', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  for (const affine of ['>=0.27.0', '>=9.0.0']) {
    const device = createDevice(root);
    await device.approvedEarlier(id, '1.7.0');
    device.release(id, '1.9.1', { engines: { affine } });
    const { host } = await device.start();
    const { PluginRow } = await loadModule(
      '../src/plugin-row.tsx',
      { React },
      {
        react: React,
        '@affine/i18n': { I18n, useI18n: () => I18n },
        './runtime': { host, usePluginRevision: () => 0 },
      }
    );
    const row = renderToStaticMarkup(
      React.createElement(PluginRow, {
        entry: host.entries.get(id),
        blocked: host.enableIssues().get(id),
        runtime: host,
      })
    );
    const runs = affine === '>=0.27.0';
    assert.equal(row.includes('Update to use this plugin again'), runs);
    assert.equal(row.includes(`Requires ${product}`), !runs);
  }
});

test('a server for earlier apps is one sentence, and approvals wait for the next one', async () => {
  const device = createDevice(root);
  device.publish(id, '1.9.1');
  await (await device.start()).host.applyChanges([id]);
  const approval = device.approved(id);
  const text = strings['com.affine.plugins.earlier-server'];
  const mocks = { '@affine/i18n': { I18n } };
  for (const variants of [undefined, []]) {
    device.respond = url =>
      url.endsWith('/index.json')
        ? Response.json(
            [id, dependencyId].map(id => ({
              ...earlier(id).entry,
              variants,
            }))
          )
        : new Response(earlier(url).manifest);
    const { discover } = await loadModule(
      '../src/catalog.ts',
      device.globals,
      mocks
    );
    const errors = [];
    assert.deepEqual(await discover(root, errors), []);
    assert.deepEqual(errors.map(String), [text]);
  }
  await device.start();
  device.respond = null;
  assert.equal(device.approved(id), approval);
  const { host } = await device.start();
  assert.equal(host.entries.get(id).source.enabled, true);
});

test('an error about the server takes the place of the advice to add a plugin', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const advice = strings['com.affine.plugins.empty-server'];
  const reason = strings['com.affine.plugins.earlier-server'];
  for (const errors of [[], [reason]]) {
    const host = {
      entries: new Map(),
      withdrawn: new Map(),
      published: new Map(),
      waitingForTurn: [],
      binding: { policy: undefined },
      server: { value: root },
      errors,
      enableIssues: () => new Map(),
      keptOff: () => ({ held: [] }),
    };
    const { PluginSettings } = await loadModule(
      '../src/plugin-settings.tsx',
      { React },
      {
        '@affine/i18n': { I18n, useI18n: () => I18n },
        react: React,
        './runtime': { host, usePluginRevision: () => 1 },
        // Only for plugins, and there are none.
        './plugin-data': {},
        './plugin-install': {},
        './plugin-row': {},
        './safe-mode': {},
        './server-store': { ServerStore: () => null },
        './settings-form': {},
        './slots': {},
      }
    );
    const page = renderToStaticMarkup(React.createElement(PluginSettings));
    assert.equal(page.includes(reason), errors.length > 0);
    assert.equal(page.includes(advice), !errors.length);
  }
});

test('one dialog approves several plugins, each with its own box', async t => {
  const device = createDevice(root);
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', { dependencies: { [dependencyId]: '^1.0.0' } });
  await (await device.start()).host.applyChanges([id, dependencyId]);
  device.publish(dependencyId, '2.0.0');
  device.release(id, '1.1.0', {
    dependencies: { [dependencyId]: '^2.0.0' },
    capabilities: ['storage'],
  });
  let { host } = await device.start();
  await host.keepVersion(id);
  await host.keepVersion(dependencyId);
  ({ host } = await device.start());
  assert.equal(host.entries.get(id).status, 'configured');
  const { dialog, accept, answer } = await review(
    t,
    host,
    host.proposeChanges([dependencyId])
  );
  const [provider, dependent] = dialog.querySelectorAll('input');
  assert.equal(provider.checked, true);
  // The user has not asked for this one.
  assert.equal(dependent.checked, false);
  assert.match(dialog.textContent, /1\.0\.0 → 2\.0\.0/);
  const warnings = dialog.querySelector('[role="status"]');
  assert.match(warnings.textContent, /will stop.* \^1\.0\.0.*2\.0\.0/);
  assert.equal(accept.disabled, false);
  provider.click();
  dependent.click();
  assert.match(warnings.textContent, /\^2\.0\.0: found 1\.0\.0/);
  assert.equal(accept.disabled, true);
  provider.click();
  assert.equal(warnings.textContent, '');
  assert.match(dialog.textContent, /New permissions:Keep its own data/);
  accept.click();
  const approved = await answer;
  assert.deepEqual(approved.map(change => change.id).sort(), [
    dependencyId,
    id,
  ]);
  await host.applyChanges(approved);
  const next = await device.start();
  assert.equal(next.host.entries.get(id).status, 'configured');
});

test('what only an unticked plugin needs is not ticked either', async t => {
  const device = createDevice(root);
  const extra = 'org.example.extra';
  device.publish(dependencyId, '1.0.0');
  device.release(id, '1.0.0', { dependencies: { [dependencyId]: '^1.0.0' } });
  await (await device.start()).host.applyChanges([id, dependencyId]);
  device.publish(dependencyId, '1.1.0');
  device.publish(extra, '1.0.0');
  device.release(id, '1.1.0', {
    dependencies: { [dependencyId]: '^1.1.0', [extra]: '^1.0.0' },
  });
  const { host } = await device.start();
  const { dialog, accept, answer } = await review(
    t,
    host,
    host.proposeChanges([dependencyId])
  );
  assert.deepEqual(
    [...dialog.querySelectorAll('input')].map(box => box.checked),
    [true, false, false]
  );
  assert.equal(accept.disabled, false);
  accept.click();
  await host.applyChanges(await answer);
  assert.equal(device.approved(extra), null);
});

test('an older and a rebuilt version are named as such', async t => {
  for (const [version, expected] of [
    ['1.1.0', /Newer version/],
    ['0.9.0', /older than the one you have/],
    ['1.0.0', /Same version number, but different files/],
  ]) {
    const device = createDevice(root);
    device.publish(id, '1.0.0');
    await (await device.start()).host.enable(id, true);
    device.publish(id, version, { 'dist/worker.js': 'changed' });
    const { host } = await device.start();
    const { dialog, answer } = await review(t, host, host.proposeChanges([id]));
    assert.match(dialog.textContent, expected);
    dialog.querySelector('button').click();
    await answer;
  }
});

test('an update says when it turns permissions off that the user turned on', async t => {
  const device = createDevice(root);
  const asks = (version, ...optionalCapabilities) =>
    device.release(id, version, { optionalCapabilities });
  asks('1.0.0', 'storage');
  await (await device.start()).host.enable(id, true);
  const { host: first } = await device.start();
  first.grants.set(first.entries.get(id), ['storage'], true);
  for (const [version, more, expected] of [
    ['1.1.0', [], false],
    ['1.2.0', ['comments.read'], true],
  ]) {
    asks(version, 'storage', ...more);
    const { host } = await device.start();
    const { dialog, answer } = await review(t, host, host.proposeChanges([id]));
    const says = dialog.textContent.includes(
      strings['com.affine.plugins.review.resets']
    );
    assert.equal(says, expected, version);
    dialog.querySelector('button').click();
    await answer;
  }
});

const workspace = () => ({
  id: 'notices',
  flavour: 'local',
  rootYDoc: new Y.Doc(),
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
});

/** The notices of one start, and what they lead to. */
async function announce(t, host, bound = true) {
  const { window, document, load } = screen(t);
  const { connectUpdates, countUpdates } = await load(
    '../src/update-notices.ts'
  );
  if (bound) {
    host.binding.set(workspace());
  }
  let opened = 0;
  const { dispose } = connectUpdates(host, () => opened++);
  t.after(dispose);
  return {
    window,
    text: () =>
      [...document.querySelectorAll('.ext-toast-text')]
        .map(node => node.textContent)
        .join('\n'),
    button: label =>
      [...document.querySelectorAll('button')].find(
        item => item.textContent === label
      ),
    opened: () => opened,
    count: () => countUpdates(host),
  };
}

test('the user is told once about each new version', async t => {
  const device = createDevice(root);
  for (const plugin of [id, dependencyId, 'org.example.unused']) {
    device.publish(plugin, '1.0.0');
  }
  await (await device.start()).host.applyChanges([id, dependencyId]);
  const notices = async (...rest) =>
    announce(t, (await device.start()).host, ...rest);
  assert.equal((await notices()).text(), '');
  for (const plugin of [id, dependencyId, 'org.example.unused']) {
    device.publish(plugin, '1.1.0');
  }
  const first = await notices();
  assert.match(first.text(), /Paused until you decide/);
  assert(
    first.text().includes(`${id}, ${dependencyId}`) ||
      first.text().includes(`${dependencyId}, ${id}`)
  );
  assert.doesNotMatch(first.text(), /unused/);
  assert.equal(first.count(), 2);
  first.button('Review').click();
  assert.equal(first.opened(), 1);
  // Not again, but the settings still show it.
  const second = await notices();
  assert.equal(second.text(), '');
  assert.equal(second.count(), 2);
  device.publish(id, '1.2.0');
  const third = await notices();
  assert(third.text().includes(id));
  assert(!third.text().includes(dependencyId));
});

test('the list of plugins takes the place of the notice', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  device.publish(id, '1.1.0');
  const { host } = await device.start();
  const { text } = await announce(t, host);
  assert.match(text(), /Paused until you decide/);
  const close = host.showList();
  assert.equal(text(), '');
  // News that arrives meanwhile is in the list, and is not told again.
  device.publish(id, '1.2.0');
  await host.checkForUpdates();
  assert.equal(text(), '');
  close();
  host.updates.emit();
  assert.equal(text(), '');
  device.publish(id, '1.3.0');
  await host.checkForUpdates();
  assert.match(text(), /New versions available/);
});

test('nothing is announced offline or before a workspace is open', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  device.publish(id, '1.1.0');
  device.respond = () => {
    throw new TypeError('Failed to fetch');
  };
  assert.equal((await announce(t, (await device.start()).host)).text(), '');
  device.respond = null;
  const { host } = await device.start();
  const early = await announce(t, host, false);
  assert.equal(early.text(), '');
  host.binding.set(workspace());
  assert.match(early.text(), /Paused until you decide/);
});

test('an open window looks for versions when the user returns, not too often', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  const { host } = await device.start();
  const { window, text, count } = await announce(t, host);
  device.publish(id, '1.1.0');
  device.requests.length = 0;
  const back = async () => {
    window.dispatchEvent(new window.Event('focus'));
    await new Promise(resolve => setTimeout(resolve, 50));
  };
  await back();
  assert.deepEqual(device.requests, []);
  t.mock.timers.tick(61 * 60_000);
  await back();
  await back();
  assert.deepEqual(device.requests, [root + 'index.json']);
  assert.match(text(), /New versions available/);
  assert.equal(count(), 1);
  assert.equal(host.entries.get(id).status, 'configured');
});

test('withdrawn and revoked plugins are announced, disabled ones are not', async t => {
  const device = createDevice(root);
  const off = 'org.example.off';
  for (const plugin of [id, dependencyId, off]) {
    device.publish(plugin, '1.0.0');
  }
  let { host } = await device.start();
  await host.applyChanges([id, dependencyId, off]);
  await host.enable(off, false);
  device.publish(off, '1.1.0');
  device.withdraw(id);
  device.revoked.set(dependencyId, [device.approval(dependencyId, '1.0.0')]);
  ({ host } = await device.start());
  const { text } = await announce(t, host);
  assert(text().includes(`No longer offered by your plugin server: ${id}`));
  assert(
    text().includes(`unsafe by your plugin server and stopped: ${dependencyId}`)
  );
  assert(!text().includes(off));
});
