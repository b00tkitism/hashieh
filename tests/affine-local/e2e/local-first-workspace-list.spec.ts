import { test } from '@affine-test/kit/playwright';
import { openHomePage } from '@affine-test/kit/utils/load-page';
import { waitForEditorLoad } from '@affine-test/kit/utils/page-logic';
import { clickSideBarAllPageButton } from '@affine-test/kit/utils/sidebar';
import {
  createLocalWorkspace,
  openWorkspaceListModal,
} from '@affine-test/kit/utils/workspace';
import { expect } from '@playwright/test';

test('just one item in the workspace list at first', async ({
  page,
  workspace,
}) => {
  await openHomePage(page);
  await waitForEditorLoad(page);
  const workspaceName = page.getByTestId('workspace-name');
  await workspaceName.click();
  await expect(page.getByTestId('workspace-card')).toHaveCount(1);
  const currentWorkspace = await workspace.current();

  expect(currentWorkspace.meta.flavour).toContain('local');
});

test('create one workspace in the workspace list', async ({
  page,
  workspace,
}) => {
  await openHomePage(page);
  await waitForEditorLoad(page);
  const newWorkspaceNameStr = 'New Workspace';
  await createLocalWorkspace({ name: newWorkspaceNameStr }, page);

  // check new workspace name
  const newWorkspaceName = page.getByTestId('workspace-name');
  await newWorkspaceName.click();

  //check workspace list length
  await expect(page.getByTestId('workspace-card')).toHaveCount(2);

  //check page list length
  await page.keyboard.press('Escape');
  await clickSideBarAllPageButton(page);
  const items = page.getByTestId('doc-list-item');
  await expect(items).toHaveCount(2);
  await page.reload();
  await expect(items).toHaveCount(2);
  const currentWorkspace = await workspace.current();

  expect(currentWorkspace.meta.flavour).toContain('local');
});

test('create multi workspace in the workspace list', async ({
  page,
  workspace,
}) => {
  await openHomePage(page);
  await waitForEditorLoad(page);
  const first = (await workspace.current()).meta.id;
  const firstName = await page.getByTestId('workspace-name').innerText();
  const secondName = 'New Workspace 2';
  const thirdName = 'New Workspace 3';
  await createLocalWorkspace({ name: secondName }, page);
  const second = (await workspace.current()).meta.id;
  await createLocalWorkspace({ name: thirdName }, page);
  const third = (await workspace.current()).meta.id;
  expect(new Set([first, second, third]).size).toBe(3);

  const cards = page.getByTestId('workspace-card');
  const active = page.getByTestId('workspace-name');
  await openWorkspaceListModal(page);
  await expect(cards).toContainText([firstName, secondName, thirdName]);
  await page.reload();
  await openWorkspaceListModal(page);
  await expect(cards).toHaveCount(3);
  await cards.nth(1).click();
  await expect(active).toHaveText(secondName);
  expect((await workspace.current()).meta).toMatchObject({
    id: second,
    flavour: 'local',
  });

  await openWorkspaceListModal(page);
  await expect(cards).toContainText([firstName, secondName, thirdName]);
  await cards.nth(2).dragTo(cards.nth(1));
  await expect(cards).toContainText([firstName, thirdName, secondName]);
  await cards.nth(1).click();
  await expect(active).toHaveText(thirdName);
  expect((await workspace.current()).meta.id).toBe(third);

  await page.reload();
  await openWorkspaceListModal(page);
  await expect(cards).toHaveCount(3);
  await expect(cards).toContainText([firstName, thirdName, secondName]);
  await cards.nth(2).click();
  await expect(active).toHaveText(secondName);
  expect((await workspace.current()).meta.id).toBe(second);
});
