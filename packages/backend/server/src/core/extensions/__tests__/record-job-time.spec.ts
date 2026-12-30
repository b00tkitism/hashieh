import { jobDraft } from '@affine/realtime/record-jobs';
import test from 'ava';

import { dueRun } from '../record-job-time';

const startAt = Date.parse;
const spec = {
  version: 1 as const,
  startAt: startAt('2026-03-07T07:30:15.200Z'),
  expiresAt: startAt('2027-01-01T00:00Z'),
  timeZone: 'America/New_York',
  repeat: 'daily' as const,
  missed: 'skip' as const,
  attempts: 3,
  steps: [{ kind: 'create' as const, values: { code: 'first' } }],
};

test('a calendar day keeps local time, skips a gap and runs once across an overlap', t => {
  const due = spec.startAt;
  t.deepEqual(dueRun(spec, due, due), {
    at: due,
    skip: false,
    next: startAt('2026-03-09T06:30:15.200Z'),
  });
  const fall = { ...spec, startAt: startAt('2026-10-31T05:30Z') };
  const first = startAt('2026-11-01T05:30Z');
  t.is(dueRun(fall, fall.startAt, fall.startAt)?.next, first);
  t.deepEqual(dueRun(fall, first, startAt('2026-11-01T06:30Z')), {
    at: first,
    skip: true,
    next: startAt('2026-11-02T06:30Z'),
  });
  const half = { ...spec, timeZone: 'Asia/Tehran' };
  t.is(dueRun(half, due, due)?.next, due + 86400000);
});
test('elapsed minutes coalesce downtime, respect expiry and do not run early', t => {
  const plan = { ...spec, repeat: { minutes: 30 } };
  const due = plan.startAt;
  t.is(dueRun(plan, due, due - 1), undefined);
  t.is(dueRun(plan, due, plan.expiresAt), undefined);
  const at = due + 10000 * 1800000;
  t.deepEqual(dueRun(plan, due, at + 60000), {
    at,
    skip: true,
    next: at + 1800000,
  });
  t.deepEqual(dueRun({ ...plan, missed: 'latest' }, due, at + 60000), {
    at,
    skip: false,
    next: at + 1800000,
  });
  t.deepEqual(dueRun({ ...plan, repeat: undefined }, due, due + 1), {
    at: due,
    skip: false,
    next: null,
  });
});
test('the operation registry rejects executable input, unknown versions and cyclic or unselected mappings', t => {
  const read = { kind: 'lookup', id: crypto.randomUUID(), fields: ['name'] };
  const write = (from: number, field: string) => ({
    kind: 'create',
    values: {},
    map: [{ from, field, into: 'label' }],
  });
  t.true(
    jobDraft.safeParse({ ...spec, steps: [read, write(0, 'name')] }).success
  );
  for (const invalid of [
    { version: 2 },
    { timeZone: 'Unknown/Test' },
    { attempts: 10 },
    { steps: [{ kind: 'script', code: 'return 1' }] },
    { steps: [read] },
    { steps: [read, write(1, 'name')] },
    { steps: [read, write(0, 'other')] },
    { steps: [read, write(0, 'name'), read] },
    { steps: [...spec.steps, { kind: 'notify', from: 1 }] },
    {
      steps: [
        {
          kind: 'request',
          from: 7,
          connection: crypto.randomUUID(),
          fields: ['name'],
        },
      ],
    },
  ]) {
    t.false(jobDraft.safeParse({ ...spec, ...invalid }).success);
  }
});
