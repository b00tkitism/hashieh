import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id as pluginId } from './host-fixture.mjs';

const read = 'records.read',
  write = 'records.write',
  manage = 'records.manage';
const invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  denied = { code: 'permission_denied' };
const registration = {
  type: 'bulk',
  version: 1,
  fields: [
    { key: 'name', kind: 'text', required: true, unique: true },
    { key: 'score', kind: 'number' },
    { key: 'published', kind: 'boolean' },
    { key: 'items', kind: 'choices', options: ['a', 'b'] },
  ],
};
const create = (name, id = crypto.randomUUID()) => ({
  action: 'create',
  type: 'bulk',
  id,
  values: { name },
});
const update = ({ id, type, version }, values) => ({
  action: 'update',
  type,
  id,
  version,
  values,
});
const statuses = ({ items }) => items.map(item => item.status);

async function setup(
  t,
  {
    capabilities = [read, write, manage],
    cloud = false,
    definition = registration,
    ...extra
  } = {}
) {
  const review = { decide: () => true, log: [] };
  const s = await collaboration(t, {
    personal: true,
    cloud,
    manifest: { sdkVersion: '1.1.0', capabilities },
    plugin: {
      configure(host) {
        host.registerRecordType(definition);
      },
      activate(ctx) {
        return ctx;
      },
    },
    review: async change => {
      review.log.push(change);
      return review.decide(change);
    },
    ...extra,
  });
  const entry = s.host.entries.get(pluginId);
  if (cloud) {
    const approval = 'sha256:' + '1'.repeat(64);
    Object.assign(entry.source, {
      approval,
      savedApproval: approval,
      hashes: new Set([approval]),
    });
  }
  const { ctx, ws } = s;
  const api = ctx.records;
  if (!cloud && capabilities.includes(manage)) await api.prepare(ws, 'bulk');
  return {
    ...s,
    review,
    entry,
    api,
    plan: (rows, options) => api.previewBulk(ws, rows, options),
    get: key => api.get(ws, key),
    async existing(name, fields = {}) {
      const draft = create(name);
      const result = await api.create(ws, {
        id: draft.id,
        type: draft.type,
        values: { name, ...fields },
      });
      assert.equal(result.status, 'ok');
      return result.record;
    },
  };
}

test('preview is dry, copied, bounded and single-use. The host reviews only the exact current subset', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-bulk'));
  const a = await s.existing('first', {
    score: 0,
    items: ['a'],
    published: false,
  });
  const b = await s.existing('second');
  const draft = create('سوم');
  const edits = [
    update(a, { score: 4, items: ['a', 'b'], published: null }),
    update(b, { score: 'bad' }),
    draft,
    create(''),
  ];
  const progress = [];
  const request = s.plan(edits, { onProgress: p => progress.push(p) });
  edits[0].values.items[1] = 'a';
  draft.values.name = 'after';
  const plan = await request;
  assert.deepEqual(statuses(plan), ['ready', 'invalid', 'ready', 'invalid']);
  assert.deepEqual(plan.items[1].issues, [{ field: 'score', code: 'type' }]);
  assert.deepEqual(plan.items[3].issues, [{ field: 'name', code: 'required' }]);
  assert.deepEqual(plan.items[0].fields, ['score', 'items', 'published']);
  assert.deepEqual(progress.at(-1), {
    stage: 'preview',
    completed: 4,
    total: 4,
  });
  assert.equal(s.review.log.length, 0);
  assert.deepEqual(await s.get(a), a);
  await assert.rejects(s.get(draft), { code: 'not_found' });
  plan.items.length = 0;
  s.review.decide = proposal => {
    assert.equal(proposal.kind, 'record-bulk');
    assert.equal(proposal.workspace.id, s.ws.id);
    assert.equal(proposal.plugin.id, pluginId);
    assert.equal(proposal.undo, false);
    assert.deepEqual(proposal.rows, [
      {
        action: 'update',
        type: a.type,
        id: a.id,
        before: { score: 0, items: ['a'], published: false },
        after: { score: 4, items: ['a', 'b'], published: null },
      },
      {
        action: 'create',
        type: draft.type,
        id: draft.id,
        before: {},
        after: { name: 'سوم' },
      },
    ]);
    proposal.rows[1].after.name = 'attempted mutation';
    return true;
  };
  const writes = await plan.apply({ onProgress: p => progress.push(p) });
  assert.equal(writes.status, 'partial');
  assert.deepEqual(statuses(writes), ['saved', 'invalid', 'saved', 'invalid']);
  assert.deepEqual(progress.at(-1), { stage: 'apply', completed: 2, total: 2 });
  assert.equal((await s.get(draft)).values.name, 'سوم');
  assert.deepEqual((await s.get(a)).values, {
    name: 'first',
    score: 4,
    items: ['a', 'b'],
  });
  assert.deepEqual(await s.get(b), b);
  await assert.rejects(plan.apply(), stale);
  s.review.decide = proposal => {
    assert.equal(proposal.undo, true);
    assert.deepEqual(proposal.rows, [
      {
        action: 'update',
        type: a.type,
        id: a.id,
        before: { score: 4, items: ['a', 'b'], published: null },
        after: { score: 0, items: ['a'], published: false },
      },
    ]);
    return true;
  };
  const undone = await writes.undo({ onProgress: p => progress.push(p) });
  assert.equal(undone.status, 'finished');
  assert.deepEqual(statuses(undone), ['saved']);
  assert.deepEqual(progress.at(-1), { stage: 'undo', completed: 1, total: 1 });
  assert.deepEqual((await s.get(a)).values, a.values);
  assert.equal((await s.get(draft)).values.name, 'سوم');
  assert.equal(undone.undo, undefined);
  await assert.rejects(writes.undo(), stale);
  writes.dispose();
});

test('rejecting a review or dismissing it during a pending decision leaves every item alone', async t => {
  const s = await setup(t);
  const a = await s.existing('A');
  const data = [update(a, { score: 2 }), create('B')];
  const plan = await s.plan(data);
  s.review.decide = () => false;
  const outcome = await plan.apply();
  assert.equal(outcome.status, 'cancelled');
  assert.deepEqual(statuses(outcome), ['cancelled', 'cancelled']);
  assert.equal(outcome.undo, undefined);
  await assert.rejects(plan.apply(), stale);
  const controller = new AbortController();
  const next = await s.plan(data);
  s.review.decide = async () => {
    controller.abort();
    return true;
  };
  const cancelled = await next.apply({ signal: controller.signal });
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(await s.get(a), a);
  await assert.rejects(s.get(data[1]), { code: 'not_found' });
});

test('partial completion and cancellation preserve earlier commits with undo for those updates only', async t => {
  const s = await setup(t);
  const a = await s.existing('A'),
    b = await s.existing('B');
  const plan = await s.plan([
    update(a, { score: 7 }),
    update(b, { score: 8 }),
    create('C'),
  ]);
  const controller = new AbortController();
  const result = await plan.apply({
    signal: controller.signal,
    onProgress({ stage, completed }) {
      if (stage === 'apply' && completed === 1) controller.abort();
    },
  });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(statuses(result), ['saved', 'cancelled', 'cancelled']);
  assert.equal((await s.get(a)).values.score, 7);
  assert.deepEqual(await s.get(b), b);
  const now = await s.get(a);
  await s.api.update(s.ws, now, { published: true });
  const attempt = await result.undo();
  assert.deepEqual(statuses(attempt), ['stale']);
  assert.equal(s.review.log.length, 1);
  assert.deepEqual((await s.get(a)).values, {
    name: 'A',
    score: 7,
    published: true,
  });
});

test('stale versions before and during review, unchanged updates and create conflicts do not replace newer data', async t => {
  const s = await setup(t);
  const a = await s.existing('A'),
    b = await s.existing('B'),
    c = await s.existing('C');
  const d = create('D');
  const plan = await s.plan([
    update(a, { score: 4 }),
    update(b, { score: 5 }),
    update(c, { name: 'C' }),
    d,
    create('E'),
  ]);
  assert.deepEqual(statuses(plan), [
    'ready',
    'ready',
    'unchanged',
    'ready',
    'ready',
  ]);
  await s.api.update(s.ws, a, { name: 'Renamed' });
  s.review.decide = async proposal => {
    assert.equal(proposal.rows.length, 3);
    await s.api.update(s.ws, b, { name: 'New' });
    await s.api.create(s.ws, {
      type: d.type,
      id: d.id,
      values: { name: 'Already here' },
    });
    return true;
  };
  const result = await plan.apply();
  assert.deepEqual(statuses(result), [
    'stale',
    'stale',
    'unchanged',
    'conflict',
    'saved',
  ]);
  assert.deepEqual((await s.get(a)).values, { name: 'Renamed' });
  assert.deepEqual((await s.get(b)).values, { name: 'New' });
  assert.deepEqual((await s.get(d)).values, { name: 'Already here' });
});

test('a late unique conflict leaves other rows eligible and identifies the field', async t => {
  const s = await setup(t);
  const plan = await s.plan([create('X'), create('X'), create('Y')]);
  const result = await plan.apply();
  assert.deepEqual(statuses(result), ['saved', 'invalid', 'saved']);
  assert.deepEqual(result.items[1].issues, [
    { code: 'duplicate', field: 'name' },
  ]);
  assert.equal(result.undo, undefined);
});

test('grant loss and restoration expires a one-use preview and undo, including after a review opened', async t => {
  const s = await setup(t);
  const a = await s.existing('A');
  const edit = await s.plan([update(a, { score: 2 })]);
  const saved = await edit.apply();
  const other = await s.plan([create('B')]);
  s.host.grants.set(s.entry, [read], false);
  s.host.grants.set(s.entry, [read], true);
  await assert.rejects(other.apply(), stale);
  await assert.rejects(saved.undo(), stale);
  const plan = await s.plan([create('C')]);
  s.review.decide = () => {
    s.host.grants.set(s.entry, [write], false);
    return true;
  };
  await assert.rejects(plan.apply(), denied);
  await assert.rejects(s.get(plan.items[0]), { code: 'not_found' });
});

test('reject missing grants, read-only workspaces, replay of disposed previews and out-of-budget input', async t => {
  for (const capabilities of [[read], [write]]) {
    const other = await setup(t, { capabilities });
    await assert.rejects(other.plan([create('A')]), {
      code: 'missing_capability',
    });
  }
  const s = await setup(t);
  await assert.rejects(s.plan([]), invalid);
  await assert.rejects(s.plan(Array.from({ length: 33 })), { code: 'limit' });
  const item = create('A');
  await assert.rejects(s.plan([item, item]), invalid);
  await assert.rejects(s.plan([{ ...item, extra: 'no' }]), invalid);
  await assert.rejects(s.plan([{ ...item, values: { items: [{}] } }]), invalid);
  await assert.rejects(
    s.plan(Array.from({ length: 18 }, () => create('x'.repeat(4096)))),
    { code: 'limit' }
  );
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(s.plan([item], { signal: abort.signal }), {
    name: 'AbortError',
  });
  const planned = await s.plan([item]);
  planned.dispose();
  await assert.rejects(planned.apply(), stale);
  const pending = [];
  for (let n = 0; n < 8; n++) pending.push(await s.plan([item]));
  await assert.rejects(s.plan([item]), { code: 'limit' });
  for (const plan of pending) plan.dispose();
  s.host.binding.canWriteWorkspace = false;
  await assert.rejects(s.plan([item]), denied);
  assert.equal(s.review.log.length, 0);
});
async function connected(t, options = {}) {
  const s = await setup(t, { cloud: true, ...options });
  const enrollmentId = crypto.randomUUID();
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const remote = {
    policyVersion: crypto.randomUUID(),
    writes: [],
    beforeRead: () => {},
    beforeConnect: () => {},
    beforeSave: () => {},
    rows: new Map(),
    refuse: undefined,
    reviewMs: undefined,
    deniedFields: new Set(),
    preflights: [],
    allowed: true,
    disconnect: false,
  };
  s.server.realtime.request = async (name, input) => {
    const { task, ...scope } = input;
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      await remote.beforeConnect();
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: {
            enrollmentId,
            policyVersion: remote.policyVersion,
            leaseId: crypto.randomUUID(),
          },
        },
      };
    }
    assert.equal(name, 'workspace.records');
    if (!remote.allowed)
      return {
        ...scope,
        result: { status: 'error', code: 'permission_denied' },
      };
    if (task.action === 'get') {
      if (task.writable) {
        if (remote.reviewMs !== undefined) scope.reviewMs = remote.reviewMs;
        remote.preflights.push(task.writable);
        if (task.writable.fields.some(field => remote.deniedFields.has(field)))
          return {
            ...scope,
            result: { status: 'error', code: 'permission_denied' },
          };
      }
      await remote.beforeRead();
      const record = remote.rows.get(task.id);
      if (record)
        return {
          ...scope,
          result: { status: 'ok', record: structuredClone(record) },
        };
      return { ...scope, result: { status: 'error', code: 'not_found' } };
    }
    assert.equal(task.action, 'save');
    remote.writes.push(task.patch);
    await remote.beforeSave();
    if (remote.disconnect) throw new Error('test response lost');
    if (remote.refuse === task.patch.id)
      return {
        ...scope,
        result: { status: 'error', code: 'permission_denied' },
      };
    const data = remote.rows.get(task.patch.id);
    assert.equal(data?.version, task.patch.expected);
    const values = { ...data?.values, ...task.patch.values };
    for (const key of Object.keys(values))
      if (values[key] === null) delete values[key];
    const record = {
      id: task.patch.id,
      type: scope.type,
      schemaVersion: scope.version,
      version: crypto.randomUUID(),
      values,
    };
    remote.rows.set(task.patch.id, record);
    return { ...scope, result: { status: 'ok', record } };
  };
  return { ...s, remote };
}

test('even create-only batches are pinned to the reviewed online policy, with fresh checks after consent', async t => {
  const s = await connected(t);
  const a = await s.plan([create('A')]);
  s.remote.policyVersion = crypto.randomUUID();
  await assert.rejects(a.apply(), denied);
  assert.equal(s.review.log.length, 0);
  const b = await s.plan([create('B')]);
  s.review.decide = () => {
    s.remote.policyVersion = crypto.randomUUID();
    return true;
  };
  await assert.rejects(b.apply(), denied);
  assert.equal(s.remote.writes.length, 0);
  const c = await s.plan([create('C')]);
  s.review.decide = () => {
    s.remote.allowed = false;
    return true;
  };
  assert.deepEqual(statuses(await c.apply()), ['denied']);
  assert.equal(s.remote.writes.length, 0);
});

test('loss of a server acknowledgement stops further writes and reports the uncertain row for reconciliation', async t => {
  const s = await connected(t);
  const a = create('A'),
    b = create('B');
  const plan = await s.plan([a, b]);
  s.remote.disconnect = true;
  const result = await plan.apply();
  assert.equal(result.status, 'partial');
  assert.deepEqual(statuses(result), ['uncertain', 'cancelled']);
  assert.equal(result.items[0].code, 'unavailable');
  assert.deepEqual(s.remote.writes, [{ id: a.id, values: a.values }]);
});

test('external cancellation while the last authorization read is outstanding suppresses dispatch', async t => {
  const s = await connected(t);
  const controller = new AbortController();
  const plan = await s.plan([create('A')]);
  s.review.decide = () => {
    s.remote.beforeRead = () => controller.abort();
    return true;
  };
  const result = await plan.apply({ signal: controller.signal });
  assert.equal(result.status, 'cancelled');
  assert.deepEqual(statuses(result), ['cancelled']);
  assert.deepEqual(s.remote.writes, []);
});
test('membership invalidation closes an open decision immediately. Quota refresh leaves unrelated reviews alone', async t => {
  const s = await connected(t);
  const started = Promise.withResolvers();
  const held = Promise.withResolvers();
  const one = await s.plan([create('A')]);
  s.review.decide = proposal => {
    started.resolve(proposal.signal);
    return held.promise;
  };
  const applying = one.apply();
  const signal = await started.promise;
  assert.equal(signal.aborted, false);
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'quota-state-changed',
  });
  assert.equal(signal.aborted, false);
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'members-updated',
  });
  assert(signal.aborted);
  await assert.rejects(applying, stale);
  held.resolve(true);
  assert.equal(s.remote.writes.length, 0);
  assert.equal(s.topic('workspace.members.changed').observers.length, 0);
  const two = await s.plan([create('B')]);
  s.review.decide = () => {
    s.topic('workspace.access.changed').next({
      changed: true,
      reason: 'quota-state-changed',
    });
    return true;
  };
  assert.deepEqual(statuses(await two.apply()), ['saved']);
  assert.equal(s.remote.writes.length, 1);
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
});
test('reversing updates releases transferred unique fields in the opposite order', async t => {
  const s = await setup(t);
  const a = await s.existing('A'),
    b = await s.existing('B');
  const plan = await s.plan([
    update(a, { name: 'C' }),
    update(b, { name: 'A' }),
  ]);
  const applied = await plan.apply();
  assert.equal(applied.status, 'finished');
  const restored = await applied.undo();
  assert.deepEqual(
    restored.items.map(row => row.id),
    [b.id, a.id]
  );
  assert.deepEqual(statuses(restored), ['saved', 'saved']);
  assert.equal((await s.get(a)).values.name, 'A');
  assert.equal((await s.get(b)).values.name, 'B');
});

test('abort during final write authorization never dispatches that write', async t => {
  const s = await connected(t);
  const plan = await s.plan([create('A')]);
  const controller = new AbortController();
  const ready = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.review.decide = () => {
    s.remote.beforeRead = () => {
      s.remote.beforeConnect = () => {
        ready.resolve();
        return release.promise;
      };
    };
    return true;
  };
  const pending = plan.apply({ signal: controller.signal });
  await ready.promise;
  controller.abort();
  release.resolve();
  const applied = await pending;
  assert.equal(applied.status, 'cancelled');
  assert.deepEqual(statuses(applied), ['cancelled']);
  assert.equal(s.remote.writes.length, 0);
});

test('an accepted request is acknowledged even if cancellation arrives after dispatch', async t => {
  const s = await connected(t);
  const plan = await s.plan([create('A'), create('B')]);
  const controller = new AbortController();
  s.remote.beforeSave = () => controller.abort();
  const applied = await plan.apply({ signal: controller.signal });
  assert.equal(applied.status, 'cancelled');
  assert.deepEqual(statuses(applied), ['saved', 'cancelled']);
  assert.equal(s.remote.writes.length, 1);
});

test('disconnect after dispatch marks that item uncertain and withdraws pending or retained authority', async t => {
  const s = await connected(t);
  const plan = await s.plan([create('A'), create('B')]);
  s.remote.beforeSave = () => s.topic('workspace.access.changed').complete();
  const applied = await plan.apply();
  assert.deepEqual(statuses(applied), ['uncertain', 'cancelled']);
  assert.equal(applied.items[0].code, 'offline');
  assert.equal(applied.undo, undefined);
  assert.equal(s.remote.writes.length, 1);
});

test('a per-row permission denial retains independent outcomes and a reviewed inverse for successful writes', async t => {
  const s = await connected(t);
  const a = await s.existing('A'),
    b = await s.existing('B');
  const plan = await s.plan([update(a, { score: 4 }), update(b, { score: 7 })]);
  s.remote.refuse = b.id;
  const applied = await plan.apply();
  assert.equal(applied.status, 'partial');
  assert.deepEqual(statuses(applied), ['saved', 'failed']);
  assert.equal(applied.items[1].code, 'permission_denied');
  const undone = await applied.undo();
  assert.deepEqual(statuses(undone), ['saved']);
  assert.deepEqual((await s.get(a)).values, a.values);
  assert.deepEqual((await s.get(b)).values, b.values);
});

test('native access changes invalidate a held preview and a held inverse between calls', async t => {
  const s = await connected(t);
  const a = await s.existing('A', { score: 5 });
  const ready = await s.plan([create('B')]);
  const plan = await s.plan([update(a, { score: null })]);
  const applied = await plan.apply();
  assert.equal(applied.status, 'finished');
  assert.equal(s.topic('workspace.members.changed').observers.length, 0);
  assert.equal(s.topic('workspace.access.changed').observers.length, 2);
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'members-updated',
  });
  assert.equal(s.topic('workspace.access.changed').observers.length, 0);
  assert.equal(s.topic('workspace.records.policy.changed').observers.length, 0);
  await assert.rejects(ready.apply(), stale);
  await assert.rejects(applied.undo(), stale);
  assert.equal(s.review.log.length, 1);
});
test('a role expiring without a native event cannot expose a cleared, now-protected value in an inverse', async t => {
  const s = await connected(t);
  const a = await s.existing('A', { score: 7316 });
  const first = await s.plan([update(a, { score: null })]);
  const applied = await first.apply();
  assert.equal(applied.status, 'finished');
  assert.equal(s.review.log.length, 1);
  assert.deepEqual((await s.get(a)).values, { name: 'A' });
  s.remote.deniedFields.add('score');
  const undone = await applied.undo();
  assert.deepEqual(statuses(undone), ['denied']);
  assert.deepEqual(undone.items[0].fields, []);
  assert.equal(s.review.log.length, 1);
  assert.deepEqual(s.remote.preflights.at(-1), {
    operation: 'change',
    fields: ['score'],
  });
  assert.equal(JSON.stringify(undone).includes('7316'), false);
  assert.equal(s.remote.writes.length, 2);
  const blocked = await s.plan([
    { ...create('B'), values: { name: 'B', score: 4 } },
    create('C'),
  ]);
  assert.deepEqual(statuses(blocked), ['denied', 'ready']);
  const next = await blocked.apply();
  assert.deepEqual(statuses(next), ['denied', 'saved']);
  assert.equal(s.review.log.at(-1).rows.length, 1);
  assert.deepEqual(s.remote.preflights.at(-1), {
    operation: 'create',
    fields: ['name'],
  });
});
test('role expiry closes a pending review even without an invalidation and an already expired comparison remains hidden', async t => {
  const s = await connected(t);
  const one = await s.plan([create('A')]);
  s.remote.reviewMs = 0;
  await assert.rejects(one.apply(), stale);
  assert.equal(s.review.log.length, 0);
  s.remote.reviewMs = 1000;
  const two = await s.plan([create('B')]);
  const decision = Promise.withResolvers();
  s.review.decide = () => decision.promise;
  await assert.rejects(two.apply(), stale);
  assert.equal(s.review.log.length, 1);
  assert(s.review.log[0].signal.aborted);
  decision.resolve(true);
  assert.equal(s.remote.writes.length, 0);
});

test('record transactions refuse unprepared inputs and local workspaces before consent', async t => {
  const s = await setup(t);
  const retryKey = s.api.allocateRetryKey();
  assert.match(retryKey, /^[a-f0-9]{8}-[a-f0-9]{4}-7/);
  const change = create('offline');
  for (const args of [
    { retryKey, changes: [] },
    { retryKey: 'invalid', changes: [change] },
    { retryKey, changes: [change, change] },
    { retryKey, changes: [{ ...change, action: 'publish' }] },
    { retryKey, changes: [change], script: 'disallowed' },
  ])
    await assert.rejects(s.api.commit(s.ws, args), invalid);
  await assert.rejects(s.api.commit(s.ws, { retryKey, changes: [change] }), {
    code: 'unavailable',
  });
  await assert.rejects(s.api.receipt(s.ws, { retryKey, type: 'bulk' }), {
    code: 'unavailable',
  });
  assert.equal(s.review.log.length, 0);
});
async function atomic(t, options = {}) {
  const s = await connected(t, options);
  const request = s.server.realtime.request;
  const review = { decisionId: crypto.randomUUID(), connectionId: 'approved' };
  const changes = [create('first'), create('second')];
  const retryKey = s.api.allocateRetryKey();
  const plan = { retryKey, changes };
  const committed = {
    status: 'committed',
    operationId: crypto.randomUUID(),
    items: changes.map(({ type, id }) => ({
      type,
      id,
      version: crypto.randomUUID(),
      changed: true,
    })),
  };
  const controls = {
    sent: 0,
    lookups: 0,
    approval: review,
    preview: undefined,
    accepted: undefined,
    reply: undefined,
  };
  s.server.realtime.request = async (name, input, args) => {
    const { task, review: actual, ...identity } = input;
    if (name === 'workspace.records.access') return request(name, input, args);
    if (name === 'workspace.records.commit') {
      if (task.action === 'receipt') {
        controls.lookups++;
        return { ...identity, result: controls.receipt ?? committed };
      }
      assert.equal(task.action, 'plan');
      controls.preview = task.transaction;
      return {
        ...identity,
        result: controls.reply ?? {
          status: 'review',
          before: [null, null],
          validFor: 30000,
          review,
        },
      };
    }
    assert.equal(name, 'workspace.records.commit.apply');
    assert.deepEqual(actual, review);
    assert.deepEqual(task.transaction, controls.preview);
    controls.sent++;
    controls.accepted = task.transaction;
    controls.beforeReply?.();
    return { ...identity, result: committed };
  };
  return {
    ...s,
    plan,
    controls,
    committed,
    commit: () => s.api.commit(s.ws, plan),
  };
}
test('atomic approval is exact, revocable and recovery returns the committed versions', async t => {
  const s = await atomic(t);
  s.review.decide = () => false;
  assert.equal(await s.commit(), 'cancelled');
  assert.equal(s.controls.sent, 0);
  s.review.decide = decision => {
    assert.equal(decision.atomic, true);
    assert.equal(decision.rows[0].after.name, 'first');
    s.plan.changes[0].values.name = 'changed during review';
    return true;
  };
  const success = await s.commit();
  assert.equal(success.status, 'committed');
  assert.equal(s.controls.accepted.operations[0].values.name, 'first');
  assert.equal(s.controls.sent, 1);
  const receipt = await s.api.receipt(s.ws, {
    type: 'bulk',
    retryKey: s.plan.retryKey,
  });
  assert.deepEqual(receipt, success);
  assert.notEqual(success.items[0].version, s.committed.items[0].version);
  s.review.decide = () => {
    s.host.grants.set(s.entry, [write], false);
    s.host.grants.set(s.entry, [write], true);
    return true;
  };
  await assert.rejects(s.commit());
  assert.equal(s.controls.sent, 1);
});
test('atomic response checks fail closed on mismatched identity and before data', async t => {
  const s = await atomic(t);
  const fail = { code: 'unavailable' };
  for (const before of [[null], [{ private: 'redacted' }, null]]) {
    s.controls.reply = {
      status: 'review',
      review: s.controls.approval,
      before,
      validFor: 10000,
    };
    await assert.rejects(s.commit(), fail);
  }
  s.controls.reply = {
    ...s.committed,
    items: [...s.committed.items].reverse(),
  };
  await assert.rejects(s.commit(), fail);
  assert.equal(s.review.log.length, 0);
  assert.equal(s.controls.sent, 0);
});

const treeDefinition = {
  type: 'bulk',
  version: 1,
  fields: [
    ...registration.fields,
    { key: 'parent', kind: 'reference', targetType: 'bulk' },
    { key: 'rank', kind: 'number', required: true },
  ],
  hierarchy: { parent: 'parent', order: 'rank' },
  relationships: [
    {
      key: 'pair',
      from: 'record',
      fromType: 'bulk',
      to: 'record',
      toType: 'bulk',
      cardinality: 'one-to-many',
    },
  ],
};
test('mixed transactions reject missing grants, undeclared endpoints, foreign stores and oversized batches before review', async t => {
  const s = await connected(t, { definition: treeDefinition });
  const retryKey = s.api.allocateRetryKey();
  const a = create('left'),
    b = create('right');
  const from = { type: 'bulk', id: a.id, version: null },
    to = { ...from, id: b.id };
  const link = { type: 'bulk', key: 'pair', action: 'link', from, to };
  const submit = (changes, relationships) =>
    s.api.commit(s.ws, { retryKey, changes, relationships });
  const undeclared = { code: 'missing_capability' };
  await assert.rejects(
    submit([a, { ...b, extensionId: 'org.example.other' }]),
    invalid
  );
  await assert.rejects(submit([a, b], [link]), undeclared);
  await assert.rejects(
    submit([{ ...from, version: 'opaque', action: 'remove' }]),
    undeclared
  );
  for (const bad of [
    { ...link, key: 'other' },
    { ...link, from: { ...from, kind: 'note', docId: 'x' } },
    { ...link, to: { ...to, workspaceId: 'other' } },
    { ...link, to: { ...to, extensionId: 'org.example.other' } },
    { ...link, to: from },
  ]) {
    await assert.rejects(submit([a, b], [bad]), invalid);
  }
  await assert.rejects(
    submit(
      [a, b],
      Array.from({ length: 15 }, () => link)
    ),
    {
      code: 'limit',
    }
  );
  await assert.rejects(
    submit([
      {
        action: 'move',
        type: 'bulk',
        id: a.id,
        version: 'opaque',
        destination: { parent: null, order: 1, scope: 'alternate' },
      },
    ]),
    invalid
  );
  assert.equal(s.review.log.length, 0);
});
test('atomic dispatch crossing a policy notice re-reads only an authorized receipt, with no second write', async t => {
  const s = await atomic(t);
  const event = () =>
    s
      .topic('workspace.records.policy.changed')
      .next({ changed: true, reason: 'record-policy-updated' });
  s.controls.beforeReply = event;
  const outcome = await s.commit();
  assert.equal(outcome.status, 'committed');
  assert.equal(s.controls.lookups, 1);
  assert.equal(s.controls.sent, 1);
  s.controls.receipt = { status: 'error', code: 'permission_denied' };
  await assert.rejects(s.commit(), denied);
  assert.equal(s.controls.lookups, 2);
  assert.equal(s.controls.sent, 2);
  s.review.decide = () => {
    event();
    return true;
  };
  await assert.rejects(s.commit(), stale);
  assert.equal(s.controls.sent, 2);
});
test('mixed deletion preview requires a complete row, and an exact removal receipt', async t => {
  const s = await atomic(t, {
    capabilities: [read, write, manage, 'records.delete'],
  });
  const original = await s.commit();
  const [{ id, type, version }] = original.items;
  const saved = s.committed.items[0];
  const plan = {
    retryKey: s.api.allocateRetryKey(),
    changes: [{ action: 'remove', id, type, version }],
  };
  const submit = () => s.api.commit(s.ws, plan);
  const preview = before => ({
    status: 'review',
    review: s.controls.approval,
    before: [before],
    validFor: 30000,
  });
  for (const partial of [null, {}, { name: 'x', unexpected: 'hidden' }]) {
    s.controls.reply = preview(partial);
    await assert.rejects(submit(), { code: 'unavailable' });
  }
  s.controls.reply = preview({ name: 'first' });
  s.review.decide = proposal => {
    assert.equal(proposal.rows[0].action, 'remove');
    assert.deepEqual(proposal.rows[0].before, { name: 'first' });
    assert.deepEqual(proposal.rows[0].after, {});
    return false;
  };
  assert.equal(await submit(), 'cancelled');
  assert.equal(s.controls.sent, 1);
  s.review.decide = () => true;
  s.committed.items = [saved];
  await assert.rejects(submit(), { code: 'unavailable' });
  s.committed.items = [
    { ...saved, removed: true, version: crypto.randomUUID() },
  ];
  await assert.rejects(submit(), { code: 'unavailable' });
  s.committed.items = [{ ...saved, removed: true }];
  const result = await submit();
  assert.equal(result.items[0].removed, true);
  assert.equal(result.items[0].version, version);
  s.host.grants.set(s.entry, ['records.delete'], false);
  await assert.rejects(
    s.api.receipt(s.ws, { type, retryKey: plan.retryKey }),
    denied
  );
});
