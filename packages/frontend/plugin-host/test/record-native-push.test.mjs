import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { id } from './host-fixture.mjs';
import { source } from './record-archives-fixture.mjs';

const fresh = () => crypto.randomUUID();
const sample = {
  type: 'sample',
  version: 1,
  fields: [{ key: 'reading', kind: 'number', required: true }],
};
const unavailable = { code: 'unavailable' };
const denied = { code: 'permission_denied' };
const stale = { code: 'stale' };

async function launch(t, platform = 'desktop', hasBridge = true) {
  const calls = [];
  const questions = [];
  const connects = [];
  const control = {
    enrollmentId: fresh(),
    policyVersion: fresh(),
    approve: () => true,
    before: () => {},
    status: {
      native: platform === 'android' ? 'android' : 'linux',
      supported: true,
      transport: 'configured',
      permission: 'default',
      enabled: false,
    },
  };
  const send = async request => {
    calls.push(request);
    await control.before(request);
    if (request.action !== 'status') {
      control.status.enabled = request.action === 'enable';
      control.status.permission = 'granted';
    }
    return { ...control.status };
  };
  const s = await collaboration(t, {
    cloud: true,
    personal: true,
    manifest: {
      platforms: [platform],
      sdkVersion: '1.1.0',
      capabilities: ['records.read', 'records.notify'],
    },
    hostOptions: {
      platform,
      recordPush: hasBridge ? send : undefined,
      async confirmChange(question) {
        questions.push(question);
        return control.approve(question);
      },
    },
    plugin: {
      configure(host) {
        for (const spec of [source, sample]) host.registerRecordType(spec);
      },
      activate: ctx => ctx,
    },
  });
  const entry = s.host.entries.get(id);
  const approval = 'sha256:' + '1'.repeat(64);
  Object.assign(entry.source, {
    deployment: true,
    approval,
    savedApproval: approval,
    hashes: new Set([approval]),
  });
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (_name, { task, ...scope }) => {
    assert.equal(task.action, 'connect');
    connects.push(task.schema.type);
    return {
      ...scope,
      result: {
        status: 'connected',
        authority: {
          policyVersion: control.policyVersion,
          enrollmentId: control.enrollmentId,
          leaseId: fresh(),
        },
      },
    };
  };
  return {
    ...s,
    calls,
    control,
    connects,
    entry,
    questions,
    supported: s.ctx.env.compatibility(['record-native-push']).supported,
    push: (action, type = 'sample', extra) =>
      s.ctx.records.delivery.push(s.ws, type, { action, ...extra }),
  };
}

for (const platform of ['android', 'desktop']) {
  test(
    'Y12 ' +
      platform +
      ' two schemas use the same reviewed device, disclosing only status',
    async t => {
      const s = await launch(t, platform);
      const native = platform === 'android' ? 'android' : 'linux';
      assert.equal(s.supported, true);
      assert.deepEqual(await s.push('status'), s.control.status);
      assert.equal(s.questions.length, 0);
      assert.equal((await s.push('enable')).enabled, true);
      assert.equal(s.questions[0].kind, 'record-follow');
      assert.equal(s.questions[0].ownerId, 'alice');
      assert.equal(s.questions[0].type, 'sample');
      assert.deepEqual(s.questions[0].change, {
        action: 'enable',
        id: s.server.baseUrl,
        native,
      });
      assert.equal((await s.push('enable', 'entry')).enabled, true);
      assert.equal(s.questions.length, 1);
      assert.equal((await s.push('disable', 'entry')).enabled, false);
      assert.deepEqual(s.questions[1].change, {
        action: 'disable',
        id: s.server.baseUrl,
        native,
      });
      assert.deepEqual(s.connects, [
        'sample',
        'sample',
        'sample',
        'entry',
        'entry',
        'entry',
      ]);
      assert.deepEqual(
        s.calls,
        ['status', 'status', 'enable', 'status', 'status', 'disable'].map(
          action => ({ action, account: 'alice', origin: s.server.baseUrl })
        )
      );
    }
  );

  test(
    'Y12 ' +
      platform +
      ' denial, disabled transport and cancellation do not enroll',
    async t => {
      const s = await launch(t, platform);
      s.control.status.permission = 'denied';
      assert.equal((await s.push('enable')).permission, 'denied');
      s.control.status.permission = 'default';
      s.control.status.transport = 'disabled';
      assert.equal((await s.push('enable')).transport, 'disabled');
      assert.equal(s.questions.length, 0);
      s.control.status.transport = 'configured';
      s.control.approve = () => false;
      assert.equal(await s.push('enable'), 'cancelled');
      s.control.approve = () => {
        s.control.policyVersion = fresh();
        return true;
      };
      await assert.rejects(s.push('enable'), stale);
      assert.ok(s.calls.every(call => call.action === 'status'));
    }
  );

  test(
    'Y12 ' +
      platform +
      ' a sign-out during the OS prompt cancels and cleans up late enrollment',
    async t => {
      const s = await launch(t, platform);
      s.control.before = request => {
        if (request.action === 'enable') s.server.account$.next(null);
      };
      await assert.rejects(s.push('enable'), { code: 'closed' });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(
        s.calls.map(call => call.action),
        ['status', 'enable', 'disable']
      );
      assert.equal(s.control.status.enabled, false);
    }
  );
}

test('Y12 mismatched requests, invalid native replies, stale access and missing grants fail closed', async t => {
  const s = await launch(t);
  await assert.rejects(
    s.push('enable', 'entry', { endpoint: 'https://fixture.invalid' }),
    { code: 'invalid' }
  );
  assert.equal(s.calls.length, 0);
  s.control.status.endpoint = 'https://fixture.invalid';
  await assert.rejects(s.push('status'), unavailable);
  delete s.control.status.endpoint;
  s.control.status.enabled = true;
  await assert.rejects(s.push('status'), unavailable);
  s.control.status.enabled = false;
  s.control.before = () => {
    throw new Error('Private provider error');
  };
  await assert.rejects(s.push('enable'), unavailable);
  const before = s.calls.length;
  for (const grant of ['records.notify', 'records.read']) {
    s.host.grants.set(s.entry, [grant], false);
    await assert.rejects(s.push('status'), denied);
    s.host.grants.set(s.entry, [grant], true);
  }
  assert.equal(s.calls.length, before);
  assert.equal(s.questions.length, 0);
});

for (const platform of ['web', 'mobile', 'ios', 'android', 'desktop']) {
  test(
    'Y12 unsupported platform or missing native bridge reports unavailable on ' +
      platform,
    async t => {
      const s = await launch(
        t,
        platform,
        !['android', 'desktop'].includes(platform)
      );
      assert.equal(s.supported, false);
      assert.equal((await s.push('status')).supported, false);
      await assert.rejects(s.push('enable'), unavailable);
      assert.equal(s.calls.length, 0);
      assert.equal(s.questions.length, 0);
    }
  );
}
