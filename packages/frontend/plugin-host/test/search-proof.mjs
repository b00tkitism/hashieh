import { expect } from '@playwright/test';

// waitForFunction treats the Promise returned by an async predicate as
// truthy, even when the resolved value is false. Poll the actual hits.
export async function assertIndexed(page, context, query, id) {
  let match;
  await expect
    .poll(
      async () => {
        const hits = await page.evaluate(
          async ({ context, query }) => {
            const ctx = window[context];
            return ctx.search.query(ctx.workspaces.current, query);
          },
          { context, query }
        );
        match = hits.find(hit => hit.blockId === id);
        return hits.map(hit => hit.blockId);
      },
      { timeout: 45000, intervals: [250, 500, 1000] }
    )
    .toContain(id);
  console.log('DocsSearchService matched', query, match);
}
