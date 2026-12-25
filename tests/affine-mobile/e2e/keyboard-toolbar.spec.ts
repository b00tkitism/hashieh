import { test } from '@affine-test/kit/mobile';
import { expect, type Page } from '@playwright/test';

const toolbar = (page: Page) => page.locator('affine-keyboard-toolbar');
const title = (page: Page) => page.locator('doc-title .inline-editor');
const lines = (page: Page) => page.locator('affine-paragraph .inline-editor');

/** A keyboard above which the page ends, as in the app for Android. */
const setKeyboard = (page: Page, isOpen: boolean) =>
  page.evaluate(isOpen => {
    const viewport = window.visualViewport!;
    for (const [key, value] of Object.entries({
      height: innerHeight - (isOpen ? 300 : 0),
      offsetTop: isOpen ? 300 : 0,
    })) {
      Object.defineProperty(viewport, key, { configurable: true, value });
    }
    viewport.dispatchEvent(new Event('resize'));
  }, isOpen);

test.beforeEach(async ({ page }) => {
  await page
    .locator('#app-tabs')
    .getByRole('tab', { name: 'New Page' })
    .click();
  await expect(title(page)).toBeVisible();
});

test('the toolbar stays when the caret goes from the title to a line', async ({
  page,
}) => {
  await title(page).tap();
  await expect(toolbar(page)).toBeVisible();
  await page.keyboard.type('Title');
  await page.keyboard.press('Enter');
  await page.keyboard.type('text');
  await expect(lines(page).first()).toHaveText('text');
  await page.waitForTimeout(300);
  await expect(toolbar(page)).toBeVisible();
  await expect(
    toolbar(page).locator('.item-container icon-button')
  ).not.toHaveCount(0);

  // On-screen keyboards can take the focus away when they close.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await title(page).tap();
  await page.waitForTimeout(300);
  await expect(toolbar(page)).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(300);
  await expect(toolbar(page)).toBeVisible();
});

test('the toolbar has no gap to a keyboard above which the page ends', async ({
  page,
}) => {
  await title(page).tap();
  const panel = toolbar(page).locator('affine-keyboard-tool-panel');
  const height = async () => (await panel.boundingBox())?.height;
  // The tabs of the app are there.
  await expect.poll(height).toBeGreaterThan(40);
  await setKeyboard(page, true);
  await expect.poll(height).toBe(0);
  await setKeyboard(page, false);
  await expect.poll(height).toBeGreaterThan(40);
});
