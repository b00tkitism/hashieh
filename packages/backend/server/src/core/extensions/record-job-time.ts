import type { JobCalendar, JobDraft } from '@affine/realtime/record-jobs';

const day = 86400000;
const minute = 60000;
type Recurrence = JobCalendar & Pick<JobDraft, 'missed'>;
type Civil = Exclude<JobCalendar['repeat'], undefined | { minutes: number }>;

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

function matches(repeat: Civil, start: number, local: number) {
  if (repeat === 'daily') return true;
  if ('days' in repeat) return ((local - start) / day) % repeat.days === 0;
  const date = new Date(local);
  const weekday = date.getUTCDay() || 7;
  if ('weekdays' in repeat) return repeat.weekdays.includes(weekday);
  const year = date.getUTCFullYear(),
    month = date.getUTCMonth();
  const anchor = new Date(start);
  const elapsed =
    (year - anchor.getUTCFullYear()) * 12 + month - anchor.getUTCMonth();
  if (elapsed % repeat.months) return false;
  const first = date.getUTCDate(),
    last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  if ('day' in repeat)
    return first === (repeat.day > 0 ? repeat.day : last + 1 + repeat.day);
  return (
    weekday === repeat.weekday &&
    Math.ceil((repeat.ordinal > 0 ? first : last + 1 - first) / 7) ===
      Math.abs(repeat.ordinal)
  );
}

// Both the scheduler and the public preview consume this iterator. Dates
// without the requested day or local time have no slot. During an overlap
// choose the earlier instant except for an explicit later starting instant.
function* instants(plan: JobCalendar, from: number) {
  const { startAt, repeat, timeZone, expiresAt } = plan;
  if (from >= expiresAt) return;
  if (!repeat) {
    if (startAt >= from) yield startAt;
    return;
  }
  if (repeat !== 'daily' && 'minutes' in repeat) {
    const period = repeat.minutes * minute;
    for (
      let at =
        startAt + Math.max(0, Math.ceil((from - startAt) / period)) * period;
      at < expiresAt;
      at += period
    )
      yield at;
    return;
  }
  const wall = civilClock(timeZone);
  const anchor = wall(startAt),
    start = Math.floor(anchor / day) * day;
  const clock = anchor - start;
  // Calendar drafts are bounded to 366 days. Sampling neighboring civil days
  // covers both sides of zone transitions including missing calendar dates.
  const offsets = new Map<number, number>();
  for (
    let local = Math.max(start, Math.floor(from / day) * day - day);
    local < expiresAt + day;
    local += day
  ) {
    if (!matches(repeat, start, local)) continue;
    const target = local + clock;
    let instant = Infinity;
    if (local === start) instant = startAt;
    else
      for (let i = -2; i <= 2; i++) {
        const sample = target + i * day;
        let offset = offsets.get(sample);
        if (offset === undefined) {
          offset = wall(sample) - sample;
          offsets.set(sample, offset);
        }
        const utc = target - offset;
        if (utc < instant && wall(utc) === target) instant = utc;
      }
    if (instant >= from && instant < expiresAt) yield instant;
  }
}

export function upcoming(plan: JobCalendar, first: number, after?: number) {
  const result: number[] = [];
  for (const time of instants(
    plan,
    after === undefined ? plan.startAt : after + 1
  )) {
    result.push(time);
    if (result.length >= first) break;
  }
  return result;
}

/** Only one logical run is admitted for a missed interval. Advance directly
 * to the next future occurrence after downtime, with no catch-up storm. */
export function dueRun(plan: Recurrence, due: number, now: number) {
  if (due > now || due < plan.startAt || now >= plan.expiresAt) return;
  let at = due,
    next: number | null = null;
  if (plan.repeat && plan.repeat !== 'daily' && 'minutes' in plan.repeat) {
    const period = plan.repeat.minutes * minute;
    at += Math.floor((now - due) / period) * period;
    next = at + period;
  } else if (plan.repeat) {
    // For dense calendars avoid enumerating every missed day after downtime.
    const from =
      plan.repeat === 'daily' || 'weekdays' in plan.repeat
        ? Math.max(due, now - 16 * day)
        : due;
    for (const slot of instants(plan, from)) {
      if (slot <= now) at = slot;
      else {
        next = slot;
        break;
      }
    }
  }
  return {
    at,
    skip: plan.missed === 'skip' && now - at >= minute,
    next: next !== null && next < plan.expiresAt ? next : null,
  };
}
