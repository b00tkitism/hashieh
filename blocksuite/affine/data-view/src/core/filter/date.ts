import { signal } from '@preact/signals-core';

import type { Literal } from '../expression/types.js';

const day = signal(0);
let views = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function midnight() {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  return date;
}
function refresh() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  if (!views) return;
  const today = midnight();
  const next = new Date(today);
  next.setDate(next.getDate() + 1);
  timer = setTimeout(refresh, Math.max(1, next.getTime() - Date.now() + 1));
  day.value = today.getTime();
}

/** One calendar clock for all mounted data views. Restore the day on
 * returning from sleep and release the timer with the last view. */
export function watchFilterDates() {
  if (++views === 1) {
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    refresh();
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--views) return;
    window.removeEventListener('focus', refresh);
    document.removeEventListener('visibilitychange', refresh);
    refresh();
  };
}

export function dateOffset(item: Literal | undefined) {
  const n = item?.relativeDays;
  return typeof n === 'number' && Number.isInteger(n) && Math.abs(n) <= 36500
    ? n
    : undefined;
}

export function filterLiteral(item?: Literal) {
  const offset = dateOffset(item);
  if (offset === undefined) return item?.value;
  const start = views ? new Date(day.value) : midnight();
  start.setDate(start.getDate() + offset);
  return start.getTime();
}
