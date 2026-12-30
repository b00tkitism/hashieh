import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { loadModule } from './load-module.mjs';
import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const uuid = () => crypto.randomUUID();
const granted = [
  ...capabilities,
  'records.jobs',
  'records.notify',
  'records.history',
  'records.connections',
  'records.share',
];
const stale = { code: 'stale' },
  denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
async function fixture(t, cloud = true) {
  const s = await archiveFixture(t, { cloud, granted });
  const { key, api, ws, server, entry, host } = s;
  const jobs = api.jobs;
  const startAt = Date.now() + 3600000;
  const draft = {
    version: 1,
    startAt,
    expiresAt: startAt + 3600000,
    timeZone: 'Asia/Tehran',
    missed: 'skip',
    attempts: 2,
    steps: [
      { kind: 'create', values: { name: 'بعد' } },
      { kind: 'notify', from: 0 },
    ],
  };
  const schedule = opts => jobs.schedule(ws, { ...key, draft }, opts);
  const grant = (name, on) => host.grants.set(entry, [name], on);
  const saved = {
    ...key,
    state: 'active',
    revision: uuid(),
    createdAt: Date.now(),
    nextAt: startAt,
    expiresAt: draft.expiresAt,
  };
  const control = {
    enrollmentId: uuid(),
    policyVersion: uuid(),
    modify: () => {},
    before: () => {},
  };
  const ticket = { decisionId: uuid(), connectionId: 'test' };
  const calls = [];
  if (cloud) {
    server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
    const original = server.realtime.request;
    server.realtime.request = async (name, input, opts) => {
      if (!name.startsWith('workspace.records'))
        return original(name, input, opts);
      const { task, review, ...identity } = input;
      control.before(task.action);
      if (name === 'workspace.records.access')
        return {
          ...identity,
          result: {
            status: 'connected',
            authority: {
              enrollmentId: control.enrollmentId,
              policyVersion: control.policyVersion,
              leaseId: uuid(),
            },
          },
        };
      const result = data => {
        const copy = structuredClone({ ...identity, result: data });
        control.modify(task.action, copy);
        return copy;
      };
      const item = { ...saved, owner: identity.accountId };
      if (task.action === 'job-occurrences')
        return result({
          status: 'occurrences',
          items: [task.calendar.startAt, task.calendar.startAt + 60_000],
        });
      if (task.action === 'schedules')
        return result({ status: 'schedules', items: [item] });
      if (task.action === 'job-runs')
        return result({ status: 'runs', schedule: item, items: [] });
      if (task.action === 'job-plan') {
        const change = task.change;
        return result({
          status: 'review',
          validFor: 60000,
          review: ticket,
          targets: [],
          draft:
            change.kind === 'schedule'
              ? change.draft
              : change.kind === 'resume' || change.kind === 'replay'
                ? draft
                : undefined,
        });
      }
      assert.equal(name, 'workspace.records.jobs.apply');
      assert.equal(task.action, 'job-apply');
      assert.deepEqual(review, ticket);
      calls.push(task.change);
      return result({ status: 'saved', schedule: item });
    };
  }
  return { ...s, grant, jobs, draft, schedule, control, calls, saved };
}
test('schedules require an online account, admin grants and bounded declarative steps', async t => {
  const local = await fixture(t, false);
  await assert.rejects(local.schedule(), unavailable);
  await assert.rejects(local.jobs.list(local.ws, local.key.type), unavailable);
  const s = await fixture(t);
  await assert.rejects(s.jobs.list(s.ws, s.key.type, { first: 33 }), invalid);
  const steps = s.draft.steps;
  s.draft.steps = [{ kind: 'notify', from: 0 }];
  await assert.rejects(s.schedule(), invalid);
  s.draft.steps = [{ kind: 'script', source: 'unknown' }];
  await assert.rejects(s.schedule(), invalid);
  s.draft.steps = steps;
  for (const grant of [
    'records.manage',
    'records.write',
    'records.jobs',
    'records.notify',
  ]) {
    s.grant(grant, false);
    await assert.rejects(s.schedule(), denied);
    s.grant(grant, true);
  }
  assert.equal(s.review.log.length, 0);
  assert.equal(s.calls.length, 0);
});
test('job review is bound to the steps, destination, policy and current account', async t => {
  const s = await fixture(t);
  s.control.modify = (action, data) => {
    if (action === 'job-plan') data.result.draft.attempts = 3;
  };
  await assert.rejects(s.schedule(), stale);
  s.control.modify = (action, data) => {
    if (action === 'job-plan')
      data.result.targets = [
        {
          connection: uuid(),
          origin: 'https://test.invalid',
          service: 'service',
          account: 'account',
        },
      ];
  };
  await assert.rejects(s.schedule(), denied);
  assert.equal(s.review.log.length, 0);
  s.control.modify = () => {};
  s.review.decide = () => false;
  assert.equal(await s.schedule(), 'cancelled');
  s.review.decide = () => {
    s.control.policyVersion = uuid();
    return true;
  };
  await assert.rejects(s.schedule(), stale);
  s.review.decide = () => {
    s.grant('records.notify', false);
    s.grant('records.notify', true);
    return true;
  };
  await assert.rejects(s.schedule());
  const controller = new AbortController();
  s.review.decide = () => {
    s.control.before = action => {
      if (action === 'connect') controller.abort();
    };
    return true;
  };
  await assert.rejects(s.schedule({ signal: controller.signal }));
  s.review.decide = () => {
    s.server.account$.next({ id: 'other', label: 'other' });
    return true;
  };
  await assert.rejects(s.schedule());
  assert.equal(s.calls.length, 0);
});
test('jobs pin reviewed contents and reject stale handles, foreign listings and substituted histories', async t => {
  const s = await fixture(t);
  const { jobs, ws, key } = s;
  s.review.decide = () => {
    s.draft.steps[0].values.name = 'changed';
    return true;
  };
  const item = await s.schedule();
  assert.equal(s.calls[0].draft.steps[0].values.name, 'بعد');
  assert.equal(s.review.log[0].kind, 'record-job');
  assert.notEqual(item.revision, s.saved.revision);
  assert.deepEqual((await jobs.list(ws, key.type)).items, [item]);
  assert.deepEqual((await jobs.runs(ws, key)).schedule, item);
  s.control.modify = (action, data) => {
    if (action === 'schedules') data.result.items[0].owner = 'other';
    if (action === 'job-runs') data.result.schedule.id = uuid();
  };
  await assert.rejects(jobs.list(ws, key.type), denied);
  await assert.rejects(jobs.runs(ws, key), denied);
  s.control.policyVersion = uuid();
  await assert.rejects(jobs.pause(ws, item), stale);
  assert.equal(s.calls.length, 1);
});
test('resuming a stored operation cannot bypass its notification or export grant', async t => {
  const s = await fixture(t);
  const ref = (await s.jobs.list(s.ws, s.key.type)).items[0];
  s.grant('records.notify', false);
  await assert.rejects(s.jobs.resume(s.ws, ref), denied);
  s.draft.steps[1] = {
    kind: 'request',
    from: 0,
    connection: uuid(),
    fields: ['name'],
  };
  s.grant('records.export', false);
  await assert.rejects(s.jobs.resume(s.ws, ref), denied);
  s.grant('records.export', true);
  s.grant('records.connections', false);
  await assert.rejects(s.jobs.resume(s.ws, ref), denied);
  assert.equal(s.review.log.length, 0);
  assert.equal(s.calls.length, 0);
});

test('review keeps Persian visible and escapes direction controls in conditions and writes', async t => {
  const s = await fixture(t);
  const { jobFields } = await loadModule(
    '../src/record-jobs-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  const text = 'عدد \u202e123';
  const draft = {
    ...s.draft,
    steps: [
      {
        kind: 'lookup',
        id: uuid(),
        fields: ['name'],
        when: [{ field: 'name', equals: text }],
      },
      { kind: 'create', values: { name: text } },
    ],
  };
  const fields = jobFields({
    type: s.key.type,
    change: { kind: 'schedule', id: s.key.id, draft },
    draft,
    targets: [],
  });
  assert.ok(fields.every(field => !field.value.includes('\u202e')));
  assert.equal(
    fields.filter(field => field.value.includes('عدد \\u202e123')).length,
    2
  );
});

function trigger(s) {
  const check = { from: 'event', field: 'size', test: 'gte', value: 1 };
  Object.assign(s.draft, {
    missed: 'latest',
    trigger: { actions: ['create'], fields: ['name', 'size'], delayMinutes: 4 },
    condition: { any: [check, { not: { ...check, test: 'eq', value: null } }] },
    steps: [
      {
        kind: 'updateEvent',
        values: {},
        map: [{ from: 'event', field: 'size', into: 'size' }],
      },
    ],
  });
}

test('event approval pins all gates, refuses revoked grants and binds the retained replay anchor', async t => {
  const s = await fixture(t);
  trigger(s);
  for (const name of ['records.history', 'records.share']) {
    s.grant(name, false);
    await assert.rejects(s.schedule(), denied);
    s.grant(name, true);
  }
  s.control.modify = (action, data) => {
    if (action === 'job-plan') data.result.draft.trigger.delayMinutes = 0;
  };
  await assert.rejects(s.schedule(), stale);
  assert.equal(s.review.log.length, 0);
  s.control.modify = () => {};
  const row = await s.schedule();
  const after = uuid();
  const again = await s.jobs.replay(s.ws, row, after);
  assert.equal(again.id, s.key.id);
  assert.equal(s.calls.at(-1).after, after);
  s.control.modify = (action, data) => {
    if (action === 'job-runs') data.result.schedule.kind = 'event';
  };
  s.grant('records.history', false);
  await assert.rejects(s.jobs.runs(s.ws, s.key), denied);
  s.grant('records.history', true);
  assert.equal((await s.jobs.runs(s.ws, s.key)).items.length, 0);
  s.review.decide = () => {
    s.grant('records.history', false);
    s.grant('records.history', true);
    return true;
  };
  await assert.rejects(s.jobs.replay(s.ws, row, null));
  assert.equal(s.calls.length, 2);
});

test('event plans refuse cycles, deep trees, undeclared inputs and unbounded action mappings', async t => {
  const s = await fixture(t);
  trigger(s);
  const cyclic = {};
  cyclic.not = cyclic;
  const leaf = { from: 'event', field: 'size', test: 'gt', value: 1 };
  const item = s.draft.condition;
  for (const condition of [
    cyclic,
    { any: [] },
    { all: Array.from({ length: 9 }, () => leaf) },
    { not: { not: { not: { not: { not: leaf } } } } },
    { ...leaf, field: 'absent' },
    { ...leaf, from: 1 },
    { ...leaf, value: 'wrong' },
    { ...leaf, run: 'script' },
  ]) {
    s.draft.condition = condition;
    await assert.rejects(s.schedule(), invalid);
  }
  s.draft.condition = item;
  s.draft.trigger.actions = ['delete'];
  await assert.rejects(s.schedule(), invalid);
  s.draft.trigger.actions = ['create'];
  s.draft.trigger.delayMinutes = 10081;
  await assert.rejects(s.schedule(), invalid);
  s.draft.trigger.delayMinutes = 2;
  s.draft.repeat = 'daily';
  await assert.rejects(s.schedule(), invalid);
  assert.equal(s.review.log.length, 0);
});

test('server occurrence previews are bounded, ordered and owner scoped', async t => {
  const s = await fixture(t);
  const { startAt, expiresAt, timeZone } = s.draft;
  const calendar = { startAt, expiresAt, timeZone, repeat: { minutes: 1 } };
  const preview = (plan, opts) =>
    s.jobs.occurrences(s.ws, s.key.type, plan, opts);
  assert.deepEqual(await preview(calendar), [startAt, startAt + 60_000]);
  await assert.rejects(preview(calendar, { first: 33 }), invalid);
  await assert.rejects(preview(calendar, { after: startAt }), unavailable);
  await assert.rejects(
    preview({ ...calendar, repeat: { weekdays: [1, 1] } }),
    invalid
  );
  await assert.rejects(
    preview({ ...calendar, repeat: { months: 1, day: 0 } }),
    invalid
  );
  s.control.modify = (action, data) => {
    if (action === 'job-occurrences') data.result.items.reverse();
  };
  await assert.rejects(preview(calendar), unavailable);
  s.control.modify = (action, data) => {
    if (action === 'job-occurrences') data.accountId = 'other';
  };
  await assert.rejects(preview(calendar), denied);
  assert.equal(s.review.log.length, 0);
});

test('batch approval pins each value and type, and rejects oversized and duplicate groups', async t => {
  const s = await fixture(t);
  const { startAt, expiresAt, attempts } = s.draft;
  const create = (name = 'پس') => ({
    type: s.key.type,
    id: uuid(),
    action: 'create',
    values: { name },
  });
  const batch = {
    ...s.key,
    startAt,
    expiresAt,
    attempts,
    chunkSize: 1,
    changes: [create(), create('دو')],
  };
  const submit = (extra = {}) => s.jobs.batch(s.ws, { ...batch, ...extra });
  for (const extra of [
    { changes: [{ ...create(), type: 'other' }] },
    { changes: [batch.changes[0], batch.changes[0]] },
    { chunkSize: 17 },
    { changes: Array.from({ length: 17 }, () => create()) },
  ]) {
    await assert.rejects(submit(extra), invalid);
  }
  s.control.modify = (action, data) => {
    if (action === 'job-plan')
      data.result.draft.batch.changes[1].values.name = 'changed';
  };
  await assert.rejects(submit(), stale);
  s.control.modify = () => {};
  s.review.decide = () => {
    batch.changes[0].values.name = 'other';
    return true;
  };
  await submit();
  assert.equal(s.calls[0].draft.batch.changes[0].values.name, 'پس');
  assert.equal(s.review.log.length, 1);
});

test('host review names event sources, exact nested comparisons, replay and each group', async t => {
  const s = await fixture(t);
  trigger(s);
  const { jobFields, jobQuestion } = await loadModule(
    '../src/record-jobs-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_target, key) => () => String(key) }),
      },
    }
  );
  const control = 'متن \u202e123';
  const event = {
    type: s.key.type,
    change: { kind: 'replay', id: uuid(), after: null },
    draft: {
      ...s.draft,
      condition: {
        not: { from: 'event', field: 'name', test: 'eq', value: control },
      },
    },
    targets: [],
  };
  const shown = jobFields(event);
  assert.ok(shown.some(x => x.value.includes('job-retained')));
  assert.ok(
    shown.some(
      x => x.value.includes('متن \\u202e123') && x.value.includes('job-not')
    )
  );
  assert.ok(jobQuestion(event).message.includes('event-detail'));
  const scheduled = {
    ...event,
    change: { kind: 'schedule', id: uuid() },
    draft: {
      ...s.draft,
      steps: [],
      trigger: undefined,
      condition: undefined,
      batch: {
        size: 1,
        changes: [{ action: 'create', id: uuid(), values: { name: control } }],
      },
    },
  };
  assert.ok(jobQuestion(scheduled).confirmLabel.includes('job-batch'));
  assert.ok(jobFields(scheduled).some(x => x.value.includes('متن \\u202e123')));
});

test('Y04 linked trigger review binds the scoped child revision, all downstream grants and redacted run history', async t => {
  const s = await fixture(t);
  assert(s.ctx.env.supports('record-job-chains'));
  trigger(s);
  s.saved.id = uuid();
  const [child] = (await s.jobs.list(s.ws, s.key.type)).items;
  s.saved.id = s.key.id;
  s.saved.kind = 'event';
  s.draft.trigger.downstream = [child];
  const receipt = '018cc251-f400-7000-8011-0123456789ab';
  const required = {
    id: child.id,
    revision: s.saved.revision,
    steps: ['updateEvent', 'notify'],
    requires: ['notify', 'request'],
  };
  const trace = { execution: uuid(), depth: 1, stop: 'fanout' };
  let substitution = false;
  s.control.modify = (action, data) => {
    if (action === 'job-plan' && data.result.draft) {
      data.result.downstream = [
        { ...required, ...(substitution ? { revision: uuid() } : {}) },
      ];
    } else if (action === 'job-runs') {
      data.result.items = [
        {
          id: receipt,
          at: Date.now(),
          state: 'completed',
          attempts: 1,
          limit: 2,
          availableAt: null,
          history: [],
          chain: trace,
        },
      ];
    }
  };
  substitution = true;
  await assert.rejects(s.schedule(), stale);
  substitution = false;
  for (const name of [
    'records.notify',
    'records.export',
    'records.connections',
  ]) {
    s.grant(name, false);
    await assert.rejects(s.schedule(), denied);
    s.grant(name, true);
  }
  assert.equal(s.review.log.length, 0);
  const parent = await s.schedule();
  assert.deepEqual(s.calls[0].draft.trigger.downstream, [
    { id: child.id, revision: s.saved.revision },
  ]);
  assert.deepEqual(s.review.log[0].downstream, [required]);
  const { jobFields, jobQuestion } = await loadModule(
    '../src/record-jobs-review.ts',
    {},
    {
      '@affine/i18n': {
        I18n: new Proxy({}, { get: (_, key) => () => String(key) }),
      },
    }
  );
  const shown = jobFields(s.review.log[0]);
  assert(
    shown.some(r => r.id?.includes(child.id) && r.id.includes(s.saved.revision))
  );
  assert(shown.some(r => r.value.includes('request')));
  const result = await s.jobs.runs(s.ws, s.key);
  assert.deepEqual(result.items[0].chain, trace);
  s.grant('records.history', false);
  await assert.rejects(s.jobs.cancelChain(s.ws, parent, receipt), denied);
  s.grant('records.history', true);
  await s.jobs.cancelChain(s.ws, parent, receipt);
  assert.equal(s.calls.at(-1).kind, 'cancelChain');
  assert.match(jobQuestion(s.review.log.at(-1)).confirmLabel, /cancel-chain/);
  trace.rootEvent = uuid();
  await assert.rejects(s.jobs.runs(s.ws, s.key), unavailable);
  s.control.policyVersion = uuid();
  await assert.rejects(s.schedule(), stale);
});

test('Z18 an optional queue summary requires its owner and a coherent reply', async t => {
  const s = await fixture(t);
  const summary = {
    waiting: 12,
    retrying: 2,
    running: 1,
    failed: 3,
    oldestReadyMs: 1200,
  };
  const runs = () => s.jobs.runs(s.ws, s.key, { summary: true });
  assert.equal((await s.jobs.runs(s.ws, s.key)).summary, undefined);
  await assert.rejects(runs(), unavailable);
  s.control.modify = (action, data) => {
    if (action === 'job-runs') data.result.summary = summary;
  };
  assert.deepEqual((await runs()).summary, summary);
  await assert.rejects(s.jobs.runs(s.ws, s.key), unavailable);
  await assert.rejects(
    s.jobs.list(s.ws, s.key.type, { summary: true }),
    invalid
  );
  summary.retrying = 13;
  await assert.rejects(runs(), unavailable);
  summary.retrying = 0;
  s.control.modify = (action, data) => {
    if (action === 'job-runs') {
      data.result.summary = summary;
      data.result.schedule.owner = 'other';
    }
  };
  await assert.rejects(runs(), denied);
  s.grant('records.jobs', false);
  await assert.rejects(runs(), denied);
});
