import { expect } from '@playwright/test';

import { test as baseTest } from './playwright';

type CurrentDocCollection = {
  meta: { id: string; flavour: string };
};

export const test = baseTest.extend<{
  workspace: {
    current: () => Promise<CurrentDocCollection>;
  };
}>({
  page: async ({ page }, use) => {
    await page.goto('/');
    const editor = page.locator('.affine-page-viewport[data-mode="page"]');
    if (process.env.AFFINE_TEST_URL) {
      // The production router can finish on Home before the first editor
      // becomes visible. Open a seeded document and still verify the editor.
      const recent = page.getByRole('switch', { name: 'Recent' });
      await expect(editor.or(recent).first()).toBeVisible({ timeout: 30000 });
      if (!(await editor.isVisible()) && (await recent.isVisible())) {
        if ((await recent.getAttribute('data-collapsed')) === 'true') {
          await recent.tap();
        }
        await page
          .getByTestId('recent-docs-list')
          .getByTestId('doc-card')
          .first()
          .tap();
      }
    }
    await expect(editor).toBeVisible({
      timeout: 30 * 1000,
    });
    await page.goto('/');
    await use(page);
    console.log(
      'Browser User Agent:',
      await page.evaluate(() => navigator.userAgent)
    );
  },
});
