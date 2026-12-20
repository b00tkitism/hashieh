import { readFile } from 'node:fs/promises';

import { test } from '@affine-test/kit/playwright';
import { openHomePage } from '@affine-test/kit/utils/load-page';
import {
  clickNewPageButton,
  clickPageMoreActions,
  getBlockSuiteEditorTitle,
  getPageByTitle,
  waitForEditorLoad,
  waitForEmptyEditor,
} from '@affine-test/kit/utils/page-logic';
import { expect } from '@playwright/test';

for (const [format, extension] of [
  ['html', 'html'],
  ['markdown', 'md'],
]) {
  test(`create a local page, reopen it and export ${format}`, async ({
    page,
    workspace,
  }) => {
    const title = `this is a new page to export ${format} content`;
    const body = `Body of the ${format} document`;
    await openHomePage(page);
    await waitForEditorLoad(page);
    await clickNewPageButton(page);
    await waitForEmptyEditor(page);
    await getBlockSuiteEditorTitle(page).fill(title);
    const paragraph = page.locator('affine-paragraph').first();
    await paragraph.click();
    await page.keyboard.insertText(body);
    await expect(paragraph).toContainText(body);
    await page.getByTestId('all-pages').click();
    await getPageByTitle(page, title).click();
    await expect(paragraph).toContainText(body);

    await clickPageMoreActions(page);
    await page.getByTestId('export-menu').hover();
    const pending = page.waitForEvent('download');
    await page.getByTestId(`export-to-${format}`).click();
    const download = await pending;
    expect(download.suggestedFilename()).toBe(`${title}.${extension}`);
    const content = await readFile(await download.path(), 'utf8');
    expect(content).toContain(body);
    expect((await workspace.current()).meta.flavour).toContain('local');
  });
}
