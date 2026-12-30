import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  disk,
  fixture,
  id,
  memory,
  page,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const { BootGuard, maxFailed } = await loadModule('../src/boot-guard.ts');
const first = 'sha256:deployed-a';
const second = 'sha256:deployed-b';
const manual = 'sha256:manual';
const strikes = 'plugin:' + id + ':failures';
const launchOptions = { activation: ['onStartup'] };

function lab(t) {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const storage = memory();
  const files = disk();
  let starts = 0;
  let reloads = 0;
  const launch = async (approval, broken = false) => {
    const source = fixture(id, launchOptions, {
      activate() {
        starts++;
        if (broken) throw new Error('fixture activation failed');
      },
    });
    source.approval = approval;
    if (approval !== manual) source.deployment = true;
    const runtime = createHost({ storage, page: page({ files }) });
    const notices = [];
    runtime.say = (text, options, closed) => {
      notices.push({ text: text(), ...options(), closed });
      return { dispose() {}, update() {} };
    };
    runtime.unsavedWork.reload = async () => {
      reloads++;
    };
    await runtime.load([source]);
    await runtime.start();
    return { runtime, entry: runtime.entries.get(id), notices };
  };
  return {
    storage,
    files,
    launch,
    get starts() {
      return starts;
    },
    get reloads() {
      return reloads;
    },
  };
}

function endStarts(files, approval, total, frozen) {
  let previous;
  for (let index = 0; index < total; index++) {
    const name = crypto.randomUUID();
    files.end(name, {
      previous,
      plugins: { [id]: { approval, phase: 'activate' } },
      frozen,
    });
    previous = name;
  }
}

test('a deployment ignores the strikes and ID-only hold of a former manual installation', async t => {
  const s = lab(t);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal((await s.launch(manual, true)).entry.status, 'failed');
    assert.equal(Number(s.storage.getItem(strikes)), attempt);
  }
  assert.equal((await s.launch(manual)).entry.status, 'disabled');
  s.files.saved.state = { held: [id], failed: maxFailed, told: true };
  const { entry, notices } = await s.launch(first);
  assert.equal(entry.status, 'active');
  assert.equal(entry.failures, 0);
  assert.equal(entry.kept, undefined);
  assert.equal(notices.length, 0);
  assert.equal(s.storage.getItem(strikes), '3');
  assert.equal((await s.launch(manual)).entry.kept, 'held');
});

test('three strikes protect just that deployment until explicit recovery, including after a replacement starts', async t => {
  const s = lab(t);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal((await s.launch(first, true)).entry.status, 'failed');
  }
  const stopped = await s.launch(first);
  assert.equal(stopped.entry.status, 'disabled');
  assert.equal(stopped.entry.failures, 3);
  assert.equal(s.starts, 3);
  assert.equal(stopped.notices.length, 1);
  stopped.notices[0].closed?.();
  assert.equal(s.reloads, 0);
  assert.equal((await s.launch(second)).entry.status, 'active');
  const rollback = await s.launch(first);
  assert.equal(rollback.entry.status, 'disabled');
  assert.equal(s.starts, 4);
  assert.equal(rollback.notices.length, 1);
  await rollback.notices[0].action.run();
  assert.equal(s.reloads, 1);
  assert.equal((await s.launch(first)).entry.status, 'active');
  assert.equal(s.starts, 5);
});

test('a successful start clears only its own strikes and device cleanup removes both formats', async t => {
  const s = lab(t);
  await s.launch(first, true);
  await s.launch(second, true);
  await s.launch(first);
  const retry = await s.launch(second, true);
  assert.equal(retry.entry.failures, 1);
  assert.equal((await s.launch(first, true)).entry.failures, 0);
  s.storage.setItem(strikes, '2');
  retry.runtime.preferences.clearDeviceData(id);
  assert.equal(
    s.storage.keys().some(key => key.startsWith(strikes)),
    false
  );
});

test('a dismissed hold or confirmed crash still offers one recovery on each launch of the exact package', async t => {
  const s = lab(t);
  for (const reason of ['held', 'accused']) {
    endStarts(
      s.files,
      first,
      reason === 'held' ? maxFailed : 2,
      reason === 'held' ? undefined : 20
    );
    const stopped = await s.launch(first);
    assert.equal(stopped.entry.kept, reason);
    assert.equal(stopped.notices.length, 1);
    stopped.notices[0].closed?.();
    await stopped.runtime.guard.told();
    assert.equal((await s.launch(second)).entry.status, 'active');
    const again = await s.launch(first);
    assert.equal(again.entry.kept, reason);
    assert.equal(again.notices.length, 1);
    assert.doesNotMatch(again.notices[0].text, /settings|manager/i);
    assert.equal(again.entry.status, 'disabled');
    await again.notices[0].action.run();
    assert.equal((await s.launch(first)).entry.status, 'active');
  }
  assert.equal(s.reloads, 2);
});

test('late evidence and an unfinished series from the previous package cannot hold a corrected deployment', async t => {
  const s = lab(t);
  endStarts(s.files, first, maxFailed);
  assert.equal((await s.launch(second)).entry.status, 'active');
  const check = async approval => {
    const guard = new BootGuard({
      storage: s.storage,
      page: page({ files: s.files }),
    });
    await guard.open([id], new Map([[id, approval]]));
    return guard;
  };
  endStarts(s.files, first, maxFailed - 1);
  await check(first);
  assert.equal(s.files.saved.state.failed, maxFailed - 1);
  endStarts(s.files, second, 1);
  const guard = await check(second);
  assert.equal(guard.keepsOff(id, second), undefined);
  assert.equal(s.files.saved.state.failed, 1);
});

test('without a witness, an older accusation does not defeat repeated-failure protection or carry over to another package', async t => {
  const { storage } = lab(t);
  storage.setItem(
    'starts',
    JSON.stringify({
      held: [id],
      accused: { [id]: manual },
      failed: maxFailed,
      told: true,
    })
  );
  const check = async approval => {
    const guard = new BootGuard({
      storage,
      page: page({ witness: undefined }),
    });
    await guard.open([id], new Map([[id, approval]]));
    return guard.keepsOff(id, approval);
  };
  for (let attempt = 0; attempt < maxFailed; attempt++) {
    assert.equal(await check(first), undefined);
  }
  assert.equal(await check(first), 'held');
  assert.equal(await check(second), undefined);
  assert.equal(await check(first), 'held');
});

test('recovering a replacement never clears crash evidence against the previous package', async t => {
  const s = lab(t);
  endStarts(s.files, first, 2, 20);
  assert.equal((await s.launch(first)).entry.kept, 'accused');
  endStarts(s.files, second, maxFailed);
  const replacement = await s.launch(second);
  assert.equal(replacement.entry.kept, 'held');
  await replacement.notices[0].action.run();
  assert.equal((await s.launch(second)).entry.status, 'active');
  assert.equal((await s.launch(first)).entry.kept, 'accused');
});
