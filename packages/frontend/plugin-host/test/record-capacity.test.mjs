import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const specs = [
  {
    type: 'station',
    version: 1,
    fields: [
      { key: 'reading', kind: 'number', required: true },
      { key: 'trace', kind: 'attachment' },
    ],
  },
  {
    type: 'catalogue',
    version: 1,
    fields: [
      { key: 'title', kind: 'text', required: true },
      { key: 'cover', kind: 'attachment' },
    ],
  },
];
const uuid = () => crypto.randomUUID();

for (const schema of specs)
  test(
    'Y05/Y09/Y11/Y13 public host capacity and retention for ' + schema.type,
    async t => {
      const s = await archiveFixture(t, {
        cloud: true,
        granted: [
          ...capabilities,
          'records.authorize',
          'records.history',
          'records.jobs',
        ],
        specs,
      });
      const { ctx, ws, api } = s;
      for (const name of [
        'record-retention',
        'record-capacity',
        'record-schedule-capacity',
        'record-file-limits',
        'record-file-transfers',
        'record-write-limits',
        'record-job-chains',
      ])
        assert(ctx.env.supports(name));
      const { type } = schema;
      const version = uuid();
      const id = uuid(),
        enrollmentId = uuid(),
        file = uuid(),
        snapshot = 'c'.repeat(64);
      const target = { type, id, field: schema.fields[1].key };
      const item = {
        type,
        id,
        version: uuid(),
        schemaVersion: 1,
        values: type === 'station' ? { reading: 12 } : { title: 'Text' },
      };
      const limits = {
        rows: 20000,
        writes: 50000,
        receipts: 50000,
        workspaceFileBytes: 107374182400,
        rowBytes: 90000000,
        files: 4,
        fileBytes: 20000000,
        fileSize: 4 * 1024 * 1024,
        pageSize: 30,
        schedules: 130,
        jobsPerDay: 4096,
        attemptsPerDay: null,
        queriesPerDay: null,
        scopes: 64,
        bindingsPerScope: 128,
        scopeBindings: 256,
        historyDays: 60,
        workspaceSchedules: 180,
        workspaceJobsPerDay: 5000,
        historyMinDays: 1,
        historyMaxDays: 90,
      };
      const history = {
        earliestAt: Date.now() - 50 * 86400000,
        events: 2,
        bytes: 1234,
        gaps: [{ reason: 'expired', before: Date.now() - 60 * 86400000 }],
        shortening: [{ days: 10, events: 1, bytes: 712 }],
      };
      const report = { limits, resetsAt: Date.now() + 1, history };
      const policy = {
        enabled: true,
        roles: [{ key: 'manager', actions: ['view', 'history'] }],
        bindings: [{ native: 'admin', role: 'manager' }],
        restrictions: [],
        limits: { historyDays: 60 },
      };
      const current = {
        enrollmentId,
        policyVersion: version,
        definitions: specs,
        policy,
        approvedAt: Date.now(),
        approvedBy: 'tester',
        packageVersion: s.entry.manifest.version,
        packageDigest: s.entry.source.approval,
      };
      const retention = {
        previousDays: 60,
        days: 10,
        losing: { events: 1, bytes: 712 },
      };
      const destination = { id: uuid(), revision: uuid() };
      let staged;
      s.server.realtime.subscribe = name =>
        s.topic(name).pipe(startWith({ type: 'ready' }));
      s.server.realtime.request = async (_name, { task, ...scope }) => {
        const result = result => ({ ...scope, result });
        switch (task.action) {
          case 'connect':
            return result({
              status: 'connected',
              authority: {
                leaseId: uuid(),
                enrollmentId,
                policyVersion: version,
              },
            });
          case 'quotas':
            assert.deepEqual(task.spec, { capacity: true });
            return result({ status: 'quotas', report });
          case 'query':
            await new Promise(resolve => setTimeout(resolve, 20));
            return result({
              status: 'page',
              items: [item],
              total: 14000,
              next: snapshot + '.1',
              snapshot,
            });
          case 'begin':
            assert.equal(task.size, 8 * 1024 * 1024 + 1);
            assert(task.size > limits.fileSize);
            return result({ status: 'error', code: 'limit' });
          case 'stage':
            assert.equal(task.field, target.field);
            staged = task.bytes;
            return result({ status: 'staged', file });
          case 'read':
            return result({
              status: 'file',
              file,
              mime: 'application/octet-stream',
              bytes: staged,
            });
          case 'schedules':
            return result({
              status: 'schedules',
              items: [
                {
                  ...destination,
                  type,
                  state: 'active',
                  kind: 'event',
                  owner: scope.accountId,
                  createdAt: Date.now(),
                  nextAt: null,
                  expiresAt: Date.now() + 3600000,
                },
              ],
            });
          case 'job-plan':
            return result({
              status: 'review',
              validFor: 60000,
              review: { decisionId: uuid(), connectionId: 'test' },
              draft: task.change.draft,
              downstream: [
                { ...destination, steps: ['updateEvent'], requires: [] },
              ],
              targets: [],
            });
          case 'authorize':
            return result({
              status: 'review',
              review: { connectionId: 'test', decisionId: uuid() },
              current,
              retention,
            });
          case 'inspect':
            return result({ status: 'policy', current });
          default:
            throw new Error('Unexpected public call');
        }
      };
      assert.deepEqual(await api.quotas(ws, type), report);
      s.host.grants.set(s.entry, ['records.history'], false);
      assert.equal((await api.quotas(ws, type)).history, undefined);
      s.host.grants.set(s.entry, ['records.history'], true);
      const page = await api.query(ws, type, { first: 1 });
      assert.equal(page.total, 14000);
      assert.equal(page.items[0].id, id);
      const timing = ctx.diagnostics
        .snapshot()
        .timings.find(series => series.name === 'records.query');
      assert(timing && timing.lastMs >= 15);
      assert.equal(timing.count, 1);
      assert(!JSON.stringify(timing).includes(id));
      const payload = new Uint8Array(2 * 1024 * 1024 + 10).fill(233);
      const uploaded = await api.stageAttachment(
        ws,
        target,
        new Blob([payload])
      );
      assert.equal(uploaded, file);
      // A new staging limit cannot make the existing response invalid.
      limits.fileSize = 100;
      const blob = await api.readAttachment(ws, { ...target, file });
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), payload);
      await assert.rejects(
        api.stageAttachment(
          ws,
          target,
          new Blob([new Uint8Array(8 * 1024 * 1024 + 1)])
        ),
        { code: 'limit' }
      );
      const [child] = (await api.jobs.list(ws, type)).items;
      const startAt = Date.now();
      s.review.decide = proposal => {
        assert.equal(proposal.kind, 'record-job');
        assert.deepEqual(proposal.draft.trigger.downstream, [destination]);
        return false;
      };
      assert.equal(
        await api.jobs.schedule(ws, {
          type,
          id: uuid(),
          draft: {
            version: 1,
            startAt,
            expiresAt: startAt + 3600000,
            timeZone: 'UTC',
            attempts: 1,
            missed: 'latest',
            trigger: {
              actions: ['create'],
              fields: [schema.fields[0].key],
              downstream: [child],
            },
            steps: [
              {
                kind: 'updateEvent',
                values:
                  type === 'station' ? { reading: 4 } : { title: 'Ready' },
              },
            ],
          },
        }),
        'cancelled'
      );
      s.review.decide = proposal => {
        assert.equal(proposal.kind, 'record-access');
        assert.deepEqual(proposal.retention, retention);
        return false;
      };
      assert.equal(
        await api.authorize(ws, {
          expected: version,
          policy: { ...policy, limits: { historyDays: 10 } },
        }),
        'cancelled'
      );
      delete limits.fileSize;
      await assert.rejects(api.quotas(ws, type), { code: 'unavailable' });
    }
  );
