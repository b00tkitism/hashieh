import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, test, vi } from 'vitest';

const files = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => files.userData },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from(value).reverse(),
    decryptString: (value: Buffer) => Buffer.from(value).reverse().toString(),
  },
}));
vi.mock('../../src/main/auth/handlers', () => ({ authHandlers: {} }));
vi.mock('../../src/main/byok-storage/handlers', () => ({
  byokStorageHandlers: {},
}));
vi.mock('../../src/main/clipboard', () => ({ clipboardHandlers: {} }));
vi.mock('../../src/main/config-storage', () => ({
  configStorageHandlers: {},
}));
vi.mock('../../src/main/find-in-page', () => ({ findInPageHandlers: {} }));
vi.mock('../../src/main/import', () => ({ importHandlers: {} }));
vi.mock('../../src/main/logger', () => ({
  getLogFilePath: vi.fn(),
  logger: { debug: vi.fn(), error: vi.fn() },
  revealLogFile: vi.fn(),
}));
vi.mock('../../src/main/recording', () => ({ recordingHandlers: {} }));
vi.mock('../../src/main/security-restrictions', () => ({
  checkSource: () => true,
}));
vi.mock('../../src/main/shared-storage', () => ({
  sharedStorageHandlers: {},
}));
vi.mock('../../src/main/ui/handlers', () => ({ uiHandlers: {} }));
vi.mock('../../src/main/updater', () => ({ updaterHandlers: {} }));
vi.mock('../../src/main/windows-manager/popup', () => ({ popupHandlers: {} }));
vi.mock('../../src/main/worker/handlers', () => ({ workerHandlers: {} }));

import { I18n } from '@affine/i18n';
import { ipcMain } from 'electron';

import { i18nHandlers, registerHandlers } from '../../src/main/handlers';
import { logger } from '../../src/main/logger';

describe('i18n IPC handlers', () => {
  afterAll(async () => {
    await I18n.changeLanguage('en');
  });

  test('changeLanguage switches the language and returns a cloneable result', async () => {
    const result = await i18nHandlers.changeLanguage(
      {} as Electron.IpcMainInvokeEvent,
      'zh-Hans'
    );

    expect(I18n.language).toBe('zh-Hans');
    expect(() => structuredClone(result)).not.toThrow();
  });
});

describe('plugin secrets IPC', () => {
  test('never logs a secret, although the app logs its IPC arguments', async () => {
    files.userData = await mkdtemp(join(tmpdir(), 'plugin-secrets-'));
    try {
      registerHandlers();
      const invoke = vi.mocked(ipcMain.handle).mock.calls.at(-1)?.[1];
      const event = {} as Electron.IpcMainInvokeEvent;
      const secret = { plugin: 'org.example.test', account: 'a', key: 'token' };
      const value = 'not-a-real-token';
      const send = (request: object) =>
        invoke?.(event, 'plugins:secrets', request);
      expect(await send({ type: 'set', ...secret, value })).toEqual({
        ok: true,
      });
      expect(await send({ type: 'get', ...secret })).toEqual({
        ok: true,
        value,
      });
      const sender = { on() {}, once() {} } as unknown as Electron.WebContents;
      const headers = [['authorization', `Bearer ${value}`]];
      expect(
        await invoke?.({ ...event, sender }, 'plugins:net', {
          type: 'open',
          id: '1',
          url: `file:///${value}`,
          method: 'GET',
          headers,
        })
      ).toMatchObject({ ok: false, code: 'invalid' });
      const logged = [logger.debug, logger.error].flatMap(
        log => vi.mocked(log).mock.calls
      );
      expect(logged.length).toBeGreaterThan(0);
      expect(JSON.stringify(logged)).not.toContain(value);
    } finally {
      await rm(files.userData, { recursive: true });
    }
  });
});
