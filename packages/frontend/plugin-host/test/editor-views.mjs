import assert from 'node:assert/strict';

// Register after the first editor exists. The mounted editor must stay in
// place. Each newly created editor should pick up the additional watcher.
export async function checkEditorViews(page) {
  const first = await page.evaluate(() => {
    const { LifeCycleWatcher } = probe.modules['@blocksuite/affine/std'];
    window.viewMounts = [];
    window.viewToken = probe.editor.registerView(
      ['page', 'edgeless', 'preview-page', 'preview-edgeless'],
      scope => {
        class LateWatcher extends LifeCycleWatcher {
          static key = 'matrix-late-watcher';

          mounted() {
            viewMounts.push({ id: this.std.store.id, scope });
          }
        }
        return LateWatcher;
      }
    );
    return probe.workspaces.current.activeDocId;
  });
  await page.getByTestId('sidebar-new-page-button').first().click();
  await page.waitForFunction(
    first =>
      !window.probe ||
      viewMounts.some(v => v.scope === 'page' && v.id !== first),
    first
  );
  assert.equal(
    await page.evaluate(() =>
      window.probe ? null : document.body.innerText.slice(-800)
    ),
    null
  );
  const doc = await page.evaluate(() => viewMounts.at(-1).id);
  await page.locator('doc-title .inline-editor').first().click();
  await page.keyboard.press('Enter');
  await page.keyboard.type('@', { delay: 50 });
  const menu = page.locator('.linked-doc-popover');
  await menu.waitFor();
  await page.keyboard.type('ProbeTarget', { delay: 50 });
  await menu
    .locator('icon-button')
    .filter({ hasText: 'New "ProbeTarget" page' })
    .click();
  await page
    .locator('affine-reference')
    .first()
    .click({ modifiers: ['Shift'] });
  const peek = page.getByTestId('peek-view-modal');
  await peek.waitFor();
  await page.waitForFunction(
    id => viewMounts.some(v => v.id !== id && /page/.test(v.scope)),
    doc
  );
  await page.keyboard.press('Escape');
  await peek.waitFor({ state: 'hidden' });
  await page.getByTestId('switch-edgeless-mode-button').first().click();
  await page.waitForFunction(
    id => viewMounts.some(v => v.scope === 'edgeless' && v.id === id),
    doc
  );
  const mounts = await page.evaluate(() => {
    viewToken.dispose();
    return viewMounts;
  });
  assert(!mounts.some(m => m.id === first));
  assert(new Set(mounts.map(m => m.id)).size >= 2);
  await page.getByTestId('switch-page-mode-button').first().click();
  await page
    .locator('[data-testid="switch-page-mode-button"][aria-checked="true"]')
    .first()
    .waitFor();
  await page.waitForFunction(
    id => matrixEditor.store.id === id && matrixEditor.isConnected,
    doc
  );
  assert.deepEqual(await page.evaluate(() => viewMounts), mounts);
  console.log(
    'Late view registration: new page, center peek, edgeless and disposal',
    mounts
  );
}
