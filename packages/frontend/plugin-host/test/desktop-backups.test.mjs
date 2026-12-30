import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const settings = 'settings.open';
const save = 'workspaces.export';
const read = 'notes.read';
const load = 'workspaces.import';
const create = 'workspaces.create';
const denied = { code: 'permission_denied' };
const unavailable = { code: 'unavailable' };
const invalid = { code: 'invalid' };
const busy = { code: 'busy' };
const stale = { code: 'stale' };
const cancelled = { status: 'cancelled', skipped: [] };
const completed = { status: 'completed', skipped: [] };
const archived = { id: 'old', name: 'نسخه', modified: 100, size: 300 };

async function setup(t, cloud = false) {
  const page = await setupWorkbench(t, cloud, [
    settings,
    save,
    read,
    load,
    create,
  ]);
  const { ctx, binding, workspace, ws, server } = page;
  const accounts = new BehaviorSubject([{ server, account: { id: 'alice' } }]);
  const rows = new BehaviorSubject([{ id: ws.id, flavour: workspace.flavour }]);
  const calls = [],
    reviews = [],
    committed = [],
    disposed = [],
    registered = [],
    opened = [];
  const state = {
    available: true,
    saved: true,
    accept: true,
    name: 'خانه',
    refreshed: 0,
  };
  const dialog = {
    async workspaceArchivePage(offset) {
      return { items: offset ? [] : [archived], more: false };
    },
    async selectWorkspaceBackup(request) {
      calls.push(request);
      const sequence = calls.length;
      await state.select?.();
      return (
        state.choice ?? {
          status: 'selected',
          token: 'secret-' + sequence,
          name: 'private.affine',
          size: 900,
        }
      );
    },
    async discardWorkspaceBackup(token) {
      disposed.push(token);
    },
    async commitWorkspaceBackup(token) {
      committed.push(token);
      const kind = calls.at(-1).kind;
      await state.write?.();
      return (
        state.reply ??
        (kind === 'export'
          ? { status: 'saved' }
          : { status: 'imported', workspaceId: 'made-' + committed.length })
      );
    },
  };
  const api = app.createDesktopBackupAdapter({
    desktop: { handler: { dialog } },
    servers: { serversWithAccount$: accounts },
    workspaces: {
      list: {
        workspaces$: rows,
        revalidate() {
          state.refreshed++;
        },
      },
    },
    register(id) {
      registered.push(id);
      rows.next([...rows.value, { id, flavour: 'local' }]);
    },
    available: () => state.available,
    saved: () => state.saved,
    name: () => state.name,
  });
  const review = {
    labels(kind) {
      return { title: kind, message: 'detail', button: 'approve' };
    },
    async choose({ owner }, list) {
      assert(owner.id && owner.name);
      const { items } = await list(0);
      return state.noSelection ? null : items[0];
    },
    async approve({ owner }, request, offer) {
      assert(owner.id && owner.name);
      reviews.push({ request, offer });
      await state.review?.();
      return state.accept;
    },
  };
  binding.desktopBackups = () => ({ ...api, review });
  binding.openSettingsPage = (destination, check) => {
    check();
    opened.push(destination);
  };
  function released() {
    assert.equal(page.ui.listeners.size, 0);
    assert.equal(accounts.observers.length, 0);
  }
  const backups = ctx.backups;
  return {
    ...page,
    accounts,
    rows,
    calls,
    reviews,
    committed,
    disposed,
    registered,
    opened,
    state,
    dialog,
    released,
    save: options => backups.requestExport(ws, options),
    load: options => backups.requestImport(options),
    recover: options => backups.requestRecovery(options),
    settings: options => backups.openBackups(options),
  };
}

test('the desktop backup page uses the native settings surface with its own grant', async t => {
  const s = await setup(t);
  s.grant(load, false);
  s.grant(save, false);
  const progress = [];
  await s.settings({ onProgress: stage => progress.push(stage) });
  assert.deepEqual(progress, ['checking', 'done']);
  assert.deepEqual(s.opened, ['backup']);
  assert.deepEqual(s.calls, []);
  s.grant(settings, false);
  await assert.rejects(s.settings(), denied);
  s.released();
});

test('unsupported platforms, shared sessions and cloud caches cannot silently start a backup', async t => {
  const s = await setup(t, true);
  await assert.rejects(s.save(), unavailable);
  s.workspace.openOptions = { isSharedMode: true };
  await assert.rejects(s.load(), e =>
    ['permission_denied', 'unavailable'].includes(e.code)
  );
  s.workspace.openOptions = {};
  s.binding.desktopBackups = undefined;
  for (const run of [s.load, s.save, s.recover, s.settings])
    await assert.rejects(run(), unavailable);
  assert.deepEqual(s.calls, []);
  s.released();
});

test('each write requires every grant and caller-supplied locations and identifiers are refused', async t => {
  const s = await setup(t);
  for (const [grant, actions] of [
    [load, [s.load, s.recover]],
    [create, [s.load, s.recover]],
    [read, [s.save]],
    [save, [s.save]],
  ]) {
    s.grant(grant, false);
    for (const action of actions) await assert.rejects(action(), denied);
    s.grant(grant, true);
  }
  for (const action of [s.save, s.load, s.recover]) {
    for (const options of [
      { path: 'a' },
      { id: 'a' },
      { signal: true },
      { onProgress: 1 },
    ])
      await assert.rejects(action(options), invalid);
  }
  await assert.rejects(s.ctx.backups.requestExport({ id: 'a/b' }), invalid);
  assert.deepEqual(s.calls, []);
  s.released();
});

test('a reviewed export reports progress without filenames or native tickets', async t => {
  const s = await setup(t);
  const progress = [];
  const report = await s.save({
    onProgress: (...args) => {
      assert.equal(args.length, 1);
      progress.push(args[0]);
    },
  });
  assert.deepEqual(report, completed);
  assert.deepEqual(progress, [
    'checking',
    'selecting',
    'review',
    'writing',
    'done',
  ]);
  assert.equal(s.calls[0].id, s.ws.id);
  assert.equal(s.calls[0].name, s.state.name);
  assert.equal(s.reviews[0].offer.token, 'secret-1');
  assert.deepEqual(s.committed, ['secret-1']);
  assert.deepEqual(s.registered, []);
  assert.deepEqual(s.disposed, []);
  s.released();
});

test('a user-selected file and archive register new local IDs without switching workspace', async t => {
  const s = await setup(t);
  assert.deepEqual(await s.load(), { ...completed, newWorkspaceId: 'made-1' });
  assert.deepEqual(await s.recover(), {
    ...completed,
    newWorkspaceId: 'made-2',
  });
  assert.equal(s.calls[0].kind, 'import');
  assert.deepEqual(s.calls[1], { kind: 'recover', archive: archived });
  assert.deepEqual(s.registered, ['made-1', 'made-2']);
  assert.equal(s.state.refreshed, 2);
  assert.equal(s.binding.current.id, s.ws.id);
  assert.deepEqual(s.disposed, []);
  s.released();
});

test('cancelled selection, declined review and skipped files never start a copy', async t => {
  const s = await setup(t);
  s.state.noSelection = true;
  assert.deepEqual(await s.recover(), cancelled);
  assert.deepEqual(s.calls, []);
  s.state.choice = { status: 'cancelled' };
  assert.deepEqual(await s.load(), cancelled);
  for (const status of ['missing-archive', 'unsupported-file']) {
    s.state.choice = { status };
    assert.deepEqual(await s.load(), { status: 'skipped', skipped: [status] });
  }
  s.state.choice = undefined;
  s.state.accept = false;
  assert.deepEqual(await s.load(), cancelled);
  await setImmediate();
  assert.deepEqual(s.disposed, ['secret-4']);
  assert.deepEqual(s.committed, []);
  s.released();
});

test('failed or unsupported native imports do not disclose the source or register a partial copy', async t => {
  const s = await setup(t);
  s.state.reply = { status: 'invalid-workspace' };
  assert.deepEqual(await s.load(), {
    status: 'skipped',
    skipped: ['invalid-workspace'],
  });
  for (const workspaceId of [s.ws.id, '../private', '']) {
    s.state.reply = { status: 'imported', workspaceId };
    await assert.rejects(s.load(), stale);
    await setImmediate();
  }
  s.state.reply = { status: 'saved' };
  await assert.rejects(s.load(), stale);
  await setImmediate();
  s.state.write = () => {
    throw new Error('/Users/alice/private.affine');
  };
  await assert.rejects(
    s.load(),
    error => error.code === 'unavailable' && !error.message.includes('private')
  );
  assert.deepEqual(s.registered, []);
  assert.equal(s.state.refreshed, 0);
  s.released();
});

test('unsaved, obstructed and renamed sources cannot pass the final write check', async t => {
  const s = await setup(t);
  s.state.saved = false;
  await assert.rejects(s.save(), busy);
  s.state.saved = true;
  s.state.available = false;
  await assert.rejects(s.load(), busy);
  s.state.available = true;
  assert.equal(s.calls.length, 0);
  s.state.review = () => {
    s.state.name = 'Different';
  };
  await assert.rejects(s.save(), stale);
  await setImmediate();
  s.state.review = () => {
    s.state.saved = false;
  };
  await assert.rejects(s.save(), busy);
  await setImmediate();
  assert.deepEqual(s.disposed, ['secret-1', 'secret-2']);
  assert.deepEqual(s.committed, []);
  s.released();
});

test('account, route or permission round trips invalidate a review even after original state returns', async t => {
  const s = await setup(t);
  s.state.review = () => {
    const before = s.accounts.value;
    s.accounts.next([]);
    s.accounts.next(before);
  };
  await assert.rejects(s.load(), stale);
  await setImmediate();
  s.state.review = () => {
    const before = s.ui.pane.history.location;
    s.ui.change({ pathname: '/all' });
    s.ui.change(before);
  };
  await assert.rejects(s.recover(), stale);
  await setImmediate();
  s.state.review = () => {
    s.grant(save, false);
    s.grant(save, true);
  };
  await assert.rejects(s.save());
  await setImmediate();
  assert.deepEqual(s.committed, []);
  assert.deepEqual(s.disposed, ['secret-1', 'secret-2', 'secret-3']);
  s.released();
});

test('the last progress callback can still withdraw approval or revoke an import grant', async t => {
  const s = await setup(t);
  const stop = new AbortController();
  await assert.rejects(
    s.save({
      signal: stop.signal,
      onProgress: stage => {
        if (stage === 'writing') stop.abort();
      },
    }),
    { name: 'AbortError' }
  );
  await setImmediate();
  await assert.rejects(
    s.recover({
      onProgress: stage => {
        if (stage === 'writing') s.grant(create, false);
      },
    })
  );
  await setImmediate();
  assert.deepEqual(s.disposed, ['secret-1', 'secret-2']);
  assert.deepEqual(s.committed, []);
  s.released();
});

test('late picker choices are discarded after abort and cannot overlap a new operation', async t => {
  const s = await setup(t);
  const stop = new AbortController();
  const held = Promise.withResolvers();
  s.state.select = () => held.promise;
  const waiting = s.load({ signal: stop.signal });
  await setImmediate();
  assert.equal(s.calls.length, 1);
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await assert.rejects(s.save(), busy);
  held.resolve();
  await setImmediate();
  assert.deepEqual(s.disposed, ['secret-1']);
  assert.deepEqual(s.committed, []);
  s.released();
});

test('a committed copy finishes registration even if the caller stops waiting', async t => {
  const s = await setup(t);
  const stop = new AbortController();
  const held = Promise.withResolvers();
  s.state.write = () => held.promise;
  const request = s.load({ signal: stop.signal });
  await setImmediate();
  assert.deepEqual(s.committed, ['secret-1']);
  stop.abort();
  await assert.rejects(request, { name: 'AbortError' });
  await assert.rejects(s.recover(), busy);
  held.resolve();
  await setImmediate();
  assert.deepEqual(s.registered, ['made-1']);
  assert.deepEqual(s.disposed, []);
  s.released();
});
