import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

test('desktop exposes only safe mode, even with legacy plugin flags and paths', async () => {
  const { pluginHandlers, checkPluginSafeMode } = await loadModule(
    '../src/desktop.ts',
    {
      process: { platform: 'linux', argv: [], resourcesPath: '/app' },
      BUILD_CONFIG: { enablePlugins: true, enablePluginNode: true },
    },
    {
      electron: { app: { isPackaged: true } },
      'node:child_process': {
        spawnSync(path) {
          assert.equal(path, '/app/plugin-shift');
          return { status: 0, stdout: 'shift' };
        },
      },
    }
  );
  assert.deepEqual(Object.keys(pluginHandlers), ['safeMode']);
  const { pluginPreload } = await loadModule('../src/preload.ts');
  const claim = pluginPreload({
    ...pluginHandlers,
    install() {
      assert.fail();
    },
    list() {
      assert.fail();
    },
  });
  const api = claim();
  assert.deepEqual(Object.keys(api), ['safeMode']);
  assert.equal(claim(), undefined);
  assert.equal(await api.safeMode(), false);
  checkPluginSafeMode();
  assert.equal(await api.safeMode(), true);
});
