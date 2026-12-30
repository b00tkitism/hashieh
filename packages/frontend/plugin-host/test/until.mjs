import assert from 'node:assert/strict';

// Tests can replace these, and move the clock.
const { performance, setTimeout } = globalThis;

/**
 * Wait until `assertion` does not throw, and return what it gives. The limit
 * is there for a test that is broken. A busy computer must never reach it.
 */
export async function eventually(assertion) {
  const end = performance.now() + 60_000;
  for (;;) {
    try {
      return await assertion();
    } catch (error) {
      if (performance.now() > end) {
        throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** Wait until `check` gives something true. */
export const until = (check, message = `Never happened: ${check}`) =>
  eventually(async () => assert(await check(), message));
