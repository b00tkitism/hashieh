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
              : change.kind === 'resume'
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
