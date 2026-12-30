import path from 'node:path';

import type { apis } from '@affine/electron-api';
import { cleanupElectronApp, test } from '@affine-test/kit/electron';
import {
  addDatabase,
  clickNewPageButton,
  getPageByTitle,
  waitForAllPagesLoad,
  waitForEditorLoad,
} from '@affine-test/kit/utils/page-logic';
import { clickSideBarAllPageButton } from '@affine-test/kit/utils/sidebar';
import {
  createLocalWorkspace,
  openWorkspaceListModal,
} from '@affine-test/kit/utils/workspace';
import { expect, type Page } from '@playwright/test';
import fs from 'fs-extra';
import { _electron as electron } from 'playwright';

declare global {
  interface Window {
    __apis: typeof apis;
  }
}

async function collectMarkdownFiles(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const out: string[] = [];

  for (const entry of entries) {
    if (entry.name === '.affine-sync') {
      continue;
    }

    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectMarkdownFiles(fullPath)));
      continue;
    }

    if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(fullPath);
    }
  }

  return out;
}

async function findMarkdownFileContaining(
  root: string,
  needle: string
): Promise<string | null> {
  const files = await collectMarkdownFiles(root);
  for (const file of files) {
    const content = (await fs.readFile(file, 'utf8')).replaceAll('\\_', '_');
    if (content.includes(needle)) {
      return file;
    }
  }
  return null;
}

async function ensureWorkspaceSelected(page: Page, name: string) {
  const title = page.getByTestId('app-sidebar').getByTestId('workspace-name');
  await expect(title).toBeVisible({ timeout: 30_000 });
  if ((await title.textContent())?.trim() !== name) {
    await openWorkspaceListModal(page);
    await page
      .getByTestId('workspace-card')
      .filter({ hasText: name })
      .first()
      .click();
    await expect(title).toHaveText(name, { timeout: 10_000 });
  }
  // A workspace can reopen on All pages without an editor. The test opens
  // the exported note by its title or ID before checking any editor content.
  await expect(page.getByTestId('all-pages')).toBeVisible();
}

const diskSyncKeys = {
  folders: 'workspace-engine:disk-sync-folders:v1',
  enabled: 'affine-flag:enable_disk_sync',
};

async function configureDiskSync(
  page: Page,
  workspaceId: string,
  workspaceName: string,
  folder: string
) {
  const keys = diskSyncKeys;
  await page.evaluate(
    async ({ workspaceId, folder, keys }) => {
      if (!window.__apis) throw new Error('Desktop APIs are unavailable');
      // This fixture reloads the app immediately after the flag change. Wait
      // for its local writes so the initial export sees the whole note.
      const current = (
        window as typeof window & {
          currentWorkspace?: {
            meta: { id: string };
            engine: {
              doc: {
                waitForUpdated(
                  id: undefined,
                  abort: AbortSignal
                ): Promise<void>;
              };
            };
          };
        }
      ).currentWorkspace;
      if (current?.meta.id !== workspaceId) {
        throw new Error('The local workspace changed before disk sync');
      }
      await current.engine.doc.waitForUpdated(
        undefined,
        AbortSignal.timeout(20_000)
      );
      await window.__apis.sharedStorage.setGlobalState(keys.folders, {
        [workspaceId]: folder,
      });
    },
    { workspaceId, folder, keys }
  );
  // Canary requests an app reload on a flag change. Stable builds and a
  // second folder binding need an explicit reload. Observe the app's own
  // leave event instead of trying to replace Location.reload.
  await Promise.all([
    page.waitForEvent('domcontentloaded', { timeout: 30_000 }),
    page
      .evaluate(async key => {
        if (!window.__apis) throw new Error('Desktop APIs are unavailable');
        let leaving = false;
        window.addEventListener(
          'affine:app-leave',
          () => {
            leaving = true;
          },
          { once: true }
        );
        await window.__apis.sharedStorage.setGlobalState(key, true);
        if (!leaving) location.reload();
      }, keys.enabled)
      .catch(error => {
        // The main process can publish the flag before its IPC reply reaches
        // the old renderer. Verify the saved values in the new document below.
        if (!/Execution context was destroyed/.test(String(error))) throw error;
      }),
  ]);
  await ensureWorkspaceSelected(page, workspaceName);
  const saved = await page.evaluate(
    async ({ keys, workspaceId }) => {
      if (!window.__apis) throw new Error('Desktop APIs are unavailable');
      const state = await window.__apis.sharedStorage.getAllGlobalState();
      return {
        enabled: state[keys.enabled],
        folder: state[keys.folders]?.[workspaceId],
      };
    },
    { keys, workspaceId }
  );
  expect(saved).toEqual({ enabled: true, folder });
}

test('disk markdown sync: export/update/import', async ({
  page,
  appInfo,
  workspace,
}) => {
  test.setTimeout(120_000);

  const runId = Date.now();

  const workspaceName = `disk-sync-e2e-${runId}`;
  await createLocalWorkspace({ name: workspaceName }, page);

  const titleA = `disk-sync-a-${runId}`;
  const bodyA1 = `SYNC_E2E_BODY_A_${runId}`;
  await clickNewPageButton(page, titleA);
  await page.locator('affine-note').first().click();
  await page.keyboard.type(bodyA1);

  const titleB = `disk-sync-b-${runId}`;
  const bodyB1 = `SYNC_E2E_BODY_B_${runId}`;
  await clickNewPageButton(page, titleB);
  await page.locator('affine-note').first().click();
  await page.keyboard.type(bodyB1);

  const w = await workspace.current();
  const syncFolder = path.join(appInfo.sessionData, 'disk-sync-e2e', w.meta.id);
  await fs.emptyDir(syncFolder);

  await configureDiskSync(page, w.meta.id, workspaceName, syncFolder);

  // 1) First-time linking: existing workspace docs should be exported to Markdown.
  await expect
    .poll(() => findMarkdownFileContaining(syncFolder, bodyA1), {
      timeout: 30_000,
    })
    .not.toBeNull();
  await expect
    .poll(() => findMarkdownFileContaining(syncFolder, bodyB1), {
      timeout: 30_000,
    })
    .not.toBeNull();

  const fileA = await findMarkdownFileContaining(syncFolder, bodyA1);
  if (!fileA) {
    throw new Error('exported markdown for doc A not found');
  }

  // 2) Workspace changes propose a candidate for an existing Markdown file.
  await clickSideBarAllPageButton(page);
  await waitForAllPagesLoad(page);
  const docAId = /^id: (.+)$/m.exec(await fs.readFile(fileA, 'utf8'))?.[1];
  expect(docAId).toBeTruthy();
  await page
    .locator(`[data-testid="doc-list-item"][data-doc-id="${docAId}"]`)
    .click();
  await waitForEditorLoad(page);

  const bodyA2 = `SYNC_E2E_BODY_A_UPDATE_${runId}`;
  await page.locator('affine-note').first().click();
  await page.keyboard.type(bodyA2);

  await expect
    .poll(
      () =>
        findMarkdownFileContaining(
          path.join(syncFolder, '.affine-sync', 'candidates'),
          bodyA2
        ),
      {
        timeout: 30_000,
      }
    )
    .not.toBeNull();
  expect(
    (await fs.readFile(fileA, 'utf8')).replaceAll('\\_', '_').includes(bodyA2)
  ).toBe(false);
  const candidate = await findMarkdownFileContaining(
    path.join(syncFolder, '.affine-sync', 'candidates'),
    bodyA2
  );
  if (!candidate) {
    throw new Error('candidate for doc A not found');
  }
  await fs.copyFile(candidate, fileA);

  // 3) Local Markdown changes should be imported back into the workspace.
  const mdEdit = `SYNC_E2E_MD_EDIT_${runId}`;
  const previous = await fs.readFile(fileA, 'utf8');
  await fs.writeFile(fileA, previous + `\n\n${mdEdit}\n`, 'utf8');

  const note = page.locator('affine-note').first();
  await expect(note.getByText(mdEdit)).toBeVisible({
    timeout: 30_000,
  });
});

test('disk markdown sync: switching folders re-exports existing docs', async ({
  page,
  appInfo,
  workspace,
}) => {
  test.setTimeout(150_000);

  const runId = Date.now();

  const workspaceName = `disk-sync-switch-${runId}`;
  await createLocalWorkspace({ name: workspaceName }, page);

  const title = `disk-sync-switch-page-${runId}`;
  const body = `SYNC_E2E_SWITCH_BODY_${runId}`;
  await clickNewPageButton(page, title);
  await page.locator('affine-note').first().click();
  await page.keyboard.type(body);

  const w = await workspace.current();
  const folderA = path.join(
    appInfo.sessionData,
    'disk-sync-e2e-switch',
    w.meta.id,
    'a'
  );
  const folderB = path.join(
    appInfo.sessionData,
    'disk-sync-e2e-switch',
    w.meta.id,
    'b'
  );
  await fs.emptyDir(folderA);
  await fs.emptyDir(folderB);

  const setFolder = (folder: string) =>
    configureDiskSync(page, w.meta.id, workspaceName, folder);

  // First bind: export should appear in folder A.
  await setFolder(folderA);
  await expect
    .poll(() => findMarkdownFileContaining(folderA, body), { timeout: 30_000 })
    .not.toBeNull();

  // Switch to a brand new empty folder: export should appear again in folder B.
  await setFolder(folderB);
  await expect
    .poll(() => findMarkdownFileContaining(folderB, body), { timeout: 30_000 })
    .not.toBeNull();
});

test('disk markdown sync: imports source edits after app restart', async ({
  page,
  electronApp,
  appInfo,
  workspace,
}) => {
  test.setTimeout(180_000);

  const runId = Date.now();
  const workspaceName = `disk-sync-restart-${runId}`;
  await createLocalWorkspace({ name: workspaceName }, page);

  const title = `disk-sync-restart-page-${runId}`;
  const body = `SYNC_E2E_RESTART_BODY_${runId}`;
  await clickNewPageButton(page, title);
  await page.locator('affine-note').first().click();
  await page.keyboard.type(body);

  const w = await workspace.current();
  const syncFolder = path.join(
    appInfo.sessionData,
    'disk-sync-e2e-restart',
    w.meta.id
  );
  await fs.emptyDir(syncFolder);
  await configureDiskSync(page, w.meta.id, workspaceName, syncFolder);
  await expect
    .poll(() => findMarkdownFileContaining(syncFolder, body), {
      timeout: 30_000,
    })
    .not.toBeNull();
  const mdFile = await findMarkdownFileContaining(syncFolder, body);
  if (!mdFile) {
    throw new Error('exported markdown before restart not found');
  }
  // Export can finish before Electron's debounced settings write. Restart
  // only once the on-disk configuration can be used by a new process.
  const statePath = await electronApp.evaluate(({ app }) =>
    app.getPath('userData')
  );
  const stateFile = path.join(statePath, 'global-state.json');
  await expect
    .poll(
      async () => {
        if (!(await fs.pathExists(stateFile))) return null;
        const state = await fs.readJson(stateFile);
        return {
          enabled: state[diskSyncKeys.enabled],
          folder: state[diskSyncKeys.folders]?.[w.meta.id],
        };
      },
      { timeout: 30_000 }
    )
    .toEqual({ enabled: true, folder: syncFolder });
  await cleanupElectronApp(electronApp);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value) {
      env[key] = value;
    }
  }
  env.SKIP_ONBOARDING = '1';
  env.AFFINE_E2E ||= '1';
  delete env.ELECTRON_RUN_AS_NODE;
  const restarted = await electron.launch({
    args: [appInfo.appPath],
    cwd: appInfo.appPath,
    env,
    colorScheme: 'light',
  });
  try {
    let reopenedPage: Page | undefined;
    await expect
      .poll(
        async () => {
          for (const candidate of restarted.windows()) {
            if (
              await candidate
                .getByTestId('app-sidebar')
                .getByTestId('workspace-name')
                .isVisible()
            ) {
              reopenedPage = candidate;
              return true;
            }
          }
          return false;
        },
        { timeout: 30_000 }
      )
      .toBe(true);
    if (!reopenedPage) {
      throw new Error('restarted workspace page not found');
    }

    await ensureWorkspaceSelected(reopenedPage, workspaceName);
    await clickSideBarAllPageButton(reopenedPage);
    await waitForAllPagesLoad(reopenedPage);
    await getPageByTitle(reopenedPage, title).click();
    await waitForEditorLoad(reopenedPage);

    const mdEdit = `SYNC_E2E_RESTART_EDIT_${runId}`;
    await fs.appendFile(mdFile, `\n\n${mdEdit}\n`, 'utf8');
    await expect(
      reopenedPage.locator('affine-note').first().getByText(mdEdit)
    ).toBeVisible({ timeout: 30_000 });
  } finally {
    await cleanupElectronApp(restarted);
  }
});

test('disk markdown sync: preserves database blocks', async ({
  page,
  appInfo,
  workspace,
}) => {
  test.setTimeout(120_000);

  const runId = Date.now();

  const workspaceName = `disk-sync-db-e2e-${runId}`;
  await createLocalWorkspace({ name: workspaceName }, page);

  const title = `disk-sync-db-${runId}`;
  const dbTitle = `SYNC_E2E_DB_TITLE_${runId}`;
  const dbBody = `SYNC_E2E_DB_BODY_${runId}`;
  await clickNewPageButton(page, title);
  await page.locator('affine-note').first().click();
  await page.keyboard.type(dbBody);
  await page.keyboard.press('Enter');
  await addDatabase(page, dbTitle);

  const w = await workspace.current();
  const syncFolder = path.join(
    appInfo.sessionData,
    'disk-sync-db-e2e',
    w.meta.id
  );
  await fs.emptyDir(syncFolder);

  await configureDiskSync(page, w.meta.id, workspaceName, syncFolder);

  // Ensure we're viewing the target page so UI assertions below are stable.
  await clickSideBarAllPageButton(page);
  await waitForAllPagesLoad(page);
  await getPageByTitle(page, title).click();
  await waitForEditorLoad(page);

  await expect
    .poll(() => findMarkdownFileContaining(syncFolder, dbBody), {
      timeout: 30_000,
    })
    .not.toBeNull();

  const mdFile = await findMarkdownFileContaining(syncFolder, dbBody);
  if (!mdFile) {
    throw new Error('exported markdown for db doc not found');
  }

  const mdEdit = `SYNC_E2E_DB_MD_EDIT_${runId}`;
  const previous = await fs.readFile(mdFile, 'utf8');
  await fs.writeFile(mdFile, previous + `\n\n${mdEdit}\n`, 'utf8');

  await expect(
    page.locator('affine-note').first().getByText(mdEdit)
  ).toBeVisible({
    timeout: 30_000,
  });

  // Database block should remain a database, not be replaced by markdown blocks.
  await expect(page.getByTestId('dv-table-view').first()).toBeVisible({
    timeout: 30_000,
  });
});
