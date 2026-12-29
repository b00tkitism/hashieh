import type { JobDraft } from '@affine/realtime/record-jobs';

const day = 86400000;
const minute = 60000;
type Recurrence = Pick<
  JobDraft,
  'repeat' | 'timeZone' | 'startAt' | 'missed' | 'expiresAt'
>;

// Return the civil date and time encoded as if it were UTC. Each conversion
// uses the server's IANA data, including fractional offsets.
function civilClock(timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
    minute: '2-digit',
    second: '2-digit',
    fractionalSecondDigits: 3,
  });
  return (time: number) => {
    const part: Record<string, number> = {};
    for (const { type, value } of formatter.formatToParts(time)) {
      if (type !== 'literal') part[type] = Number(value);
    }
    return Date.UTC(
      part.year,
      part.month - 1,
      part.day,
      part.hour,
      part.minute,
      part.second,
      part.fractionalSecond
    );
  };
}

function daily(startAt: number, zone: string, due: number, now: number) {
  const wall = civilClock(zone);
  const localDay = Math.floor(wall(now) / day) * day;
  const time = wall(startAt) % day;
  const offsets = new Set<number>();
  // Include both sides of a daylight-saving transition and a possible
  // skipped date. Nonexistent times are omitted. An overlap runs once at
  // its first occurrence, except for an explicitly later initial instant.
  for (let d = -3; d <= 4; d++) {
    const t = localDay + d * day;
    offsets.add(wall(t) - t);
  }
  let at = due,
    next: number | null = null;
  for (let d = -2; d <= 3; d++) {
    const target = localDay + d * day + time;
    let instant = Infinity;
    for (const offset of offsets) {
      const utc = target - offset;
      if (wall(utc) === target) instant = Math.min(instant, utc);
    }
    if (!Number.isFinite(instant) || instant < due) continue;
    if (instant <= now) at = Math.max(at, instant);
    else {
      next = instant;
      break;
    }
  }
  return { at, next };
}

/** Only one logical run is admitted for a missed interval. Advance directly
 * to the next future occurrence after downtime, with no catch-up storm. */
export function dueRun(plan: Recurrence, due: number, now: number) {
  if (due > now || due < plan.startAt || now >= plan.expiresAt) return;
  let at = due,
    next: number | null = null;
  if (plan.repeat === 'daily')
    ({ at, next } = daily(plan.startAt, plan.timeZone, due, now));
  else if (plan.repeat) {
    const period = plan.repeat.minutes * minute;
    at += Math.floor((now - due) / period) * period;
    next = at + period;
  }
  return {
    at,
    skip: plan.missed === 'skip' && now - at >= minute,
    next: next !== null && next < plan.expiresAt ? next : null,
  };
}
