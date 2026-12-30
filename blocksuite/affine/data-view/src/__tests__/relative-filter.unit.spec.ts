/** @vitest-environment happy-dom */
import { computed } from '@preact/signals-core';
import { afterEach, expect, test, vi } from 'vitest';

import { filterLiteral, watchFilterDates } from '../core/filter/date.js';

const tomorrow = { type: 'literal', value: 1, relativeDays: 1 } as const;

afterEach(() => {
  vi.useRealTimers();
});

test('one local calendar refreshes active filters at midnight and on returning from sleep', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59, 999));
  const initialTimers = vi.getTimerCount();
  const first = watchFilterDates();
  const last = watchFilterDates();
  try {
    expect(vi.getTimerCount()).toBe(initialTimers + 1);
    const date = computed(() => filterLiteral(tomorrow));
    expect(date.value).toBe(+new Date(2027, 0, 1));
    vi.advanceTimersByTime(4);
    expect(date.value).toBe(+new Date(2027, 0, 2));
    first();
    expect(vi.getTimerCount()).toBe(initialTimers + 1);
    vi.setSystemTime(new Date(2027, 1, 28, 12));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(date.value).toBe(+new Date(2027, 2, 1));
    vi.setSystemTime(new Date(2027, 2, 5, 12));
    window.dispatchEvent(new Event('focus'));
    expect(date.value).toBe(+new Date(2027, 2, 6));
  } finally {
    first();
    last();
  }
  expect(vi.getTimerCount()).toBe(initialTimers);
  window.dispatchEvent(new Event('focus'));
  expect(vi.getTimerCount()).toBe(initialTimers);
});

test('detached views use the current local day and ignore invalid offsets', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2028, 2, 1, 6));
  expect(filterLiteral({ ...tomorrow, relativeDays: -1 })).toBe(
    +new Date(2028, 1, 29)
  );
  for (const relativeDays of [undefined, 1.5, 36501, Number.NaN]) {
    expect(filterLiteral({ ...tomorrow, relativeDays })).toBe(1);
  }
  expect(vi.getTimerCount()).toBe(0);
});
