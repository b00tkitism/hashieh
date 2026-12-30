import { ProjectRoot, test } from '@affine-test/kit/playwright';
import { openHomePage } from '@affine-test/kit/utils/load-page';
import {
  clickNewPageButton,
  waitForEditorLoad,
} from '@affine-test/kit/utils/page-logic';
import {
  closeSettingModal,
  openSettingModal,
  openWorkspaceSettingPanel,
} from '@affine-test/kit/utils/setting';
import {
  createLocalWorkspace,
  openWorkspaceListModal,
} from '@affine-test/kit/utils/workspace';
import { expect, type Locator } from '@playwright/test';

async function expectBlueAvatar(avatar: Locator) {
  await expect(avatar).toBeVisible();
  // Image decoding and painting can finish after the canvas is mounted.
  await expect
    .poll(() =>
      avatar.evaluate(node => {
        const context = node.querySelector('canvas')?.getContext('2d');
        return context && Array.from(context.getImageData(1, 1, 1, 1).data);
      })
    )
    .toEqual([0, 0, 255, 255]);
}

test('should create a page with a local first avatar and remove it', async ({
  page,
  workspace,
}) => {
  await openHomePage(page);
  await waitForEditorLoad(page);
  await clickNewPageButton(page);

  const current = page
    .getByTestId('app-sidebar')
    .getByTestId('current-workspace-card');
  const currentName = current.getByTestId('workspace-name');
  const currentAvatar = current.getByTestId('workspace-avatar');
  const settingsAvatar = page.getByTestId('workspace-setting-avatar');
  const originalName = await currentName.innerText();
  const originalId = (await workspace.current()).meta.id;
  const name = 'Avatar ' + crypto.randomUUID();
  await createLocalWorkspace({ name }, page);
  await expect
    .poll(async () => (await workspace.current()).meta.id)
    .not.toBe(originalId);
  const target = (await workspace.current()).meta;
  expect(target.flavour).toContain('local');

  const switchTo = async (label: string, id: string) => {
    await openWorkspaceListModal(page);
    await page
      .getByTestId('workspace-card')
      .filter({ has: page.getByText(label, { exact: true }) })
      .getByTestId('workspace-avatar')
      .click();
    await expect(currentName).toHaveText(label);
    await expect.poll(async () => (await workspace.current()).meta.id).toBe(id);
  };

  await openSettingModal(page);
  await openWorkspaceSettingPanel(page);
  await page
    .getByTestId('upload-avatar')
    .setInputFiles(ProjectRoot.join('tests', 'fixtures', 'blue.png').value);
  // Closing settings disposes the profile writer and cancels an unfinished upload.
  await expectBlueAvatar(settingsAvatar);
  await closeSettingModal(page);

  await switchTo(originalName, originalId);
  await switchTo(name, target.id);
  await expectBlueAvatar(currentAvatar);

  await openSettingModal(page);
  await openWorkspaceSettingPanel(page);
  await expectBlueAvatar(settingsAvatar);
  await settingsAvatar.hover();
  await page.getByTestId('workspace-setting-remove-avatar-button').click();
  await expect(settingsAvatar.locator('canvas')).toHaveCount(0);
  await closeSettingModal(page);

  await switchTo(originalName, originalId);
  await switchTo(name, target.id);
  await expect(currentAvatar).toBeVisible();
  await expect(currentAvatar.locator('canvas')).toHaveCount(0);
});
