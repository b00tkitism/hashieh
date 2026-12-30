import test from 'ava';

import { dueRun, upcoming } from '../record-job-time';

// These fixtures use absolute instants. The worker must not depend on the
// test process's local clock, current date, or default timezone.
const instant = Date.parse;
const day = 86_400_000;

function daily(timeZone: string, start: string) {
  const startAt = instant(start);
  return {
    timeZone,
    startAt,
    repeat: 'daily' as const,
    expiresAt: startAt + 366 * day,
    missed: 'latest' as const,
  };
}

test('worker calendar keeps an explicitly selected second overlap instant', t => {
  const plan = daily('America/New_York', '2026-11-01T06:30:12.345Z');
  const next = instant('2026-11-02T06:30:12.345Z');
  t.is(dueRun(plan, plan.startAt, plan.startAt - 1), undefined);
  t.deepEqual(dueRun(plan, plan.startAt, plan.startAt), {
    at: plan.startAt,
    next,
    skip: false,
  });
  // A backwards correction after admission cannot schedule the same slot.
  t.is(dueRun(plan, next, plan.startAt - 3_600_000), undefined);
});

test('worker calendar skips a missing civil date without shifting wall time', t => {
  const plan = daily('Pacific/Apia', '2011-12-29T20:45:00.025Z');
  // Local 10:45 on December 29 is followed by local 10:45 on December 31.
  const next = instant('2011-12-30T20:45:00.025Z');
  t.deepEqual(dueRun(plan, plan.startAt, plan.startAt), {
    at: plan.startAt,
    next,
    skip: false,
  });
  const missed = { ...plan, missed: 'skip' as const };
  t.deepEqual(dueRun(missed, plan.startAt, next + 59_999), {
    at: next,
    next: next + day,
    skip: false,
  });
  t.deepEqual(dueRun(missed, plan.startAt, next + 60_000), {
    at: next,
    next: next + day,
    skip: true,
  });
});

test('worker calendar coalesces a leap-day outage and excludes the precise end', t => {
  const plan = daily('Asia/Kathmandu', '2024-01-30T18:45:00.001Z');
  const last = instant('2024-02-28T18:45:00.001Z');
  const end = last + day;
  plan.expiresAt = end;
  t.deepEqual(dueRun(plan, plan.startAt, end - 1), {
    at: last,
    next: null,
    skip: false,
  });
  t.is(dueRun(plan, plan.startAt, end), undefined);
});

test('worker calendar preview and admission agree for short months and relative weekdays', t => {
  const base = daily('UTC', '2024-01-30T12:15:00Z');
  const short = { ...base, repeat: { months: 1, day: 31 } };
  const last = { ...base, repeat: { months: 1, day: -1 } };
  const lastMonday = {
    ...base,
    repeat: { months: 2, weekday: 1, ordinal: -1 },
  };
  t.deepEqual(upcoming(short, 4), [
    instant('2024-01-31T12:15:00Z'),
    instant('2024-03-31T12:15:00Z'),
    instant('2024-05-31T12:15:00Z'),
    instant('2024-07-31T12:15:00Z'),
  ]);
  t.deepEqual(upcoming(last, 2), [
    instant('2024-01-31T12:15:00Z'),
    instant('2024-02-29T12:15:00Z'),
  ]);
  t.deepEqual(upcoming(lastMonday, 2), [
    instant('2024-03-25T12:15:00Z'),
    instant('2024-05-27T12:15:00Z'),
  ]);
  for (const plan of [short, last, lastMonday]) {
    const [first, second, third] = upcoming(plan, 3);
    t.deepEqual(upcoming(plan, 2, first), [second, third]);
    t.deepEqual(dueRun(plan, first, third - 1), {
      at: second,
      next: third,
      skip: false,
    });
    t.is(dueRun(plan, third, second), undefined);
  }
});

test('worker calendar previews weekday, elapsed and local intervals on opposite sides of DST', t => {
  const anchor = daily('America/New_York', '2026-03-06T14:30:00Z');
  const friday = anchor.startAt;
  const monday = instant('2026-03-09T13:30:00Z');
  const weekdays = { ...anchor, repeat: { weekdays: [1, 5] } };
  t.deepEqual(upcoming(weekdays, 2), [friday, monday]);
  t.deepEqual(dueRun(weekdays, friday, friday), {
    at: friday,
    next: monday,
    skip: false,
  });
  t.deepEqual(upcoming({ ...anchor, repeat: { days: 3 } }, 2), [
    friday,
    monday,
  ]);
  t.deepEqual(upcoming({ ...anchor, repeat: { minutes: 3 * 1440 } }, 2), [
    friday,
    monday + 3_600_000,
  ]);
  const spring = daily('America/New_York', '2026-03-07T07:30:00Z');
  t.deepEqual(upcoming({ ...spring, repeat: { weekdays: [7] } }, 1), [
    instant('2026-03-15T06:30:00Z'),
  ]);
});
