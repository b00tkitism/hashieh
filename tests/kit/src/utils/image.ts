import { Path } from '@affine-tools/utils/path';
import { expect, type Page } from '@playwright/test';

export async function importImage(page: Page, pathInFixtures: string) {
  await page.evaluate(() => {
    // Force fallback to input[type=file] in tests
    // See https://github.com/microsoft/playwright/issues/8850
    window.showOpenFilePicker = undefined;
  });

  const images = page.locator('affine-page-image img');
  const count = await images.count();
  // Enter in the title creates a paragraph and moves the caret asynchronously.
  await page.waitForFunction(
    () =>
      !!getSelection()?.focusNode?.parentElement?.closest('affine-paragraph')
  );
  await page.keyboard.press('/');
  const menu = page.locator('affine-slash-menu');
  await expect(menu.locator('.slash-menu')).toBeVisible();
  await page.keyboard.type('image');
  const insert = menu.getByTestId('Image');
  await expect(insert).toBeVisible();
  const [fileChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    insert.click(),
  ]);
  await fileChooser.setFiles(
    Path.dir(import.meta.url).join('../../../fixtures', pathInFixtures).value
  );
  await expect(images).toHaveCount(count + 1);
  await expect
    .poll(() =>
      images.evaluateAll(nodes =>
        nodes.every(
          img => img instanceof HTMLImageElement && img.naturalWidth > 0
        )
      )
    )
    .toBe(true);
}
