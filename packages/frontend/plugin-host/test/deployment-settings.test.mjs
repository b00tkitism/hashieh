import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { loadModule } from './load-module.mjs';

const render = (component, props) =>
  renderToStaticMarkup(React.createElement(component, props));
const blank = () => null;
const childrenOnly = ({ children }) => children;
const strings = new Proxy({}, { get: (_, key) => () => key });
const omit = (...paths) => Object.fromEntries(paths.map(key => [key, {}]));
const owner = 'org.example.notes';
const key = 'plugin:section:' + owner + ':reading';
const legacy = 'plugin:' + owner;
const basic = {
  id: owner,
  name: 'Package name',
  contributes: { settings: {}, slots: [], commands: [] },
};

function result(useValue) {
  const record = mock.fn();
  function Probe() {
    record(useValue());
    return null;
  }
  render(Probe);
  return record.mock.calls[0].arguments[0];
}

async function setup(deploymentPlugins = true) {
  const config = { enablePlugins: true, deploymentPlugins };
  const globals = {
    React,
    BUILD_CONFIG: config,
    environment: {},
    window: new EventTarget(),
    document: new EventTarget(),
  };
  const entry = {
    manifest: basic,
    validate: () => true,
    status: 'active',
    source: {
      installed: true,
      recorded: true,
      schema: {
        properties: { size: { type: 'number' }, private: { type: 'string' } },
      },
    },
  };
  const section = {
    key,
    owner,
    id: 'reading',
    instance: 'unique',
    title: 'Reading / خواندن',
    keys: ['size'],
    valid: () => true,
  };
  const channel = { subscribe: () => () => {} };
  const host = {
    entries: new Map([[owner, entry]]),
    withdrawn: new Map(),
    published: new Map(),
    waitingForTurn: [],
    binding: { current: true, opened: channel },
    updates: channel,
    listOpened: channel,
    errors: [],
    server: { value: 'example' },
    enableIssues: () => new Map(),
    keptOff: () => ({ held: [] }),
    isOn: () => true,
    dependents: () => [],
    revision: 1,
    views: { find: () => ({ problem: 'missing' }) },
  };
  const runtime = { host, usePluginRevision: () => 1 };
  const mocks = {
    react: React,
    '@affine/i18n': { I18n: strings, useI18n: () => strings },
    './runtime': runtime,
    './plugin': { isEnabled: s => s === 'active', hasUpdate: () => true },
    './ui': { notify: () => assert.fail('management toast') },
    './i18n': { localiseSchema: schema => schema },
    './settings-style': { settingsStyle: '' },
    './glyph': { Glyph: blank },
    './slots': { PluginSlot: () => 'automatic-slot' },
  };
  const load = (path, extra = {}) =>
    loadModule(path, globals, { ...mocks, ...extra });
  const updates = await load('../src/update-notices.ts');
  const safe = await load('../src/safe-mode.tsx', { './startup': {} });
  const settings = await load('../src/plugin-settings.tsx', {
    ...omit(
      './plugin-data',
      './plugin-install',
      './review-dialog',
      './give-focus'
    ),
    './plugin-row': { PluginRow: () => 'package-row' },
    './server-store': { ServerStore: () => 'server-catalog' },
    './workspace-extension-settings': {
      WorkspaceExtensionSettings: () => 'workspace-policy',
    },
    './settings-return': {
      lastSettingsView: () => {
        assert.equal(
          deploymentPlugins,
          false,
          'management state must stay unmounted'
        );
        return {};
      },
    },
    './settings-navigation': {
      settingsSections: () => (section.valid() ? [section] : []),
    },
    './settings-form': {
      SettingsForm: ({ schema }) =>
        'fields-' + Object.keys(schema.properties).join('-'),
    },
    './safe-mode': safe,
    './update-notices': updates,
  });
  const targets = await load(
    '../../core/src/components/plugin-view/settings-tab.ts',
    { '@affine-ext/host': settings }
  );
  return {
    config,
    host,
    settings,
    safe,
    runtime,
    section,
    load,
    updates,
    targets,
  };
}

test('deployment settings show only live, named fields and never mount the manager, server controls, safe mode or automatic slots', async () => {
  const { config, host, settings, safe, runtime, section, updates, targets } =
    await setup();
  const {
    PluginSettings,
    MobilePluginSections,
    usePluginSettingsTabs,
    usePluginUpdateCount,
  } = settings;
  assert.equal(render(PluginSettings), '');
  assert.equal(render(PluginSettings, { pluginId: owner }), '');
  assert.equal(render(PluginSettings, { pluginId: 'manage' }), '');
  assert.equal(render(safe.SafeModeSettings, { runtime: host }), '');
  assert.deepEqual(
    result(usePluginSettingsTabs).map(t => [t.key, t.title]),
    [[key, section.title]]
  );
  assert.equal(result(usePluginUpdateCount), 0);
  assert.equal(updates.countUpdates(host), 0);
  const notices = updates.connectUpdates(host, () =>
    assert.fail('management link')
  );
  notices.dispose();
  const target = tab => result(() => targets.useAvailableSettingTab(tab));
  for (const blocked of [
    'plugin:manage',
    legacy,
    'plugin:section:unknown',
    'plugin:',
  ])
    assert.equal(target(blocked), undefined);
  assert.equal(target('about'), 'about');
  assert.equal(target(key), key);
  for (const html of [
    render(PluginSettings, { pluginId: key.slice(7) }),
    render(MobilePluginSections),
  ]) {
    assert.match(html, /Reading \/ خواندن/);
    assert.match(html, /fields-size/);
    assert.doesNotMatch(
      html,
      /private|Package name|automatic-slot|workspace-policy|server-catalog/
    );
  }
  section.valid = () => false;
  assert.equal(target(key), undefined);
  assert.equal(render(PluginSettings, { pluginId: key.slice(7) }), '');
  assert.equal(render(MobilePluginSections), '');
  runtime.host = undefined;
  runtime.safeModeHost = host;
  assert.equal(render(PluginSettings), '');
  assert.equal(render(PluginSettings, { pluginId: key.slice(7) }), '');
  config.enablePlugins = false;
  assert.equal(target(key), undefined);
});

test('development builds retain automatic settings, manager, safe mode and the review badge', async () => {
  const { settings, host, safe, targets } = await setup(false);
  assert.deepEqual(
    result(settings.usePluginSettingsTabs).map(t => t.key),
    [legacy, key]
  );
  assert.equal(result(settings.usePluginUpdateCount), 1);
  assert.equal(
    result(() => targets.useAvailableSettingTab('plugin:manage')),
    'plugin:manage'
  );
  const menu = render(settings.PluginSettings);
  assert.match(menu, /plugins.add/);
  assert.match(menu, /server-catalog/);
  assert.match(menu, /workspace-policy/);
  assert.match(
    render(settings.PluginSettings, { pluginId: owner }),
    /automatic-slot/
  );
  assert.match(
    render(safe.SafeModeSettings, { runtime: host }),
    /data-plugins-off/
  );
});

test('unavailable feature views have no installation text or management buttons, while ordinary retry and reload still work', async () => {
  for (const deployment of [true, false]) {
    const { host, load } = await setup(deployment);
    const { PluginView } = await load('../src/views.tsx', {
      ...omit('./mount', './view-registry'),
      './lifetime': { Signal: class {} },
    });
    const view = () =>
      render(PluginView, {
        pluginId: owner,
        viewId: 'inbox',
        workspaceId: 'test',
        location: 'main',
        params: {},
        onSettings: () => {},
      });
    const missing = view();
    if (deployment)
      assert.doesNotMatch(missing, /plugins.view.(settings|missing)|<button/);
    else assert.match(missing, /plugins.view.settings/);
    host.views.find = () => ({ problem: 'approval' });
    if (deployment)
      assert.doesNotMatch(view(), /plugins.view.(settings|approval)|<button/);
    else assert.match(view(), /plugins.view.approval/);
    host.views.find = () => ({
      problem: 'failed',
      retry: () => {},
      reason: 'install from server',
    });
    if (deployment) assert.doesNotMatch(view(), /install from server/);
    assert.match(view(), /Retry/);
    host.views.find = () => ({ problem: 'reload' });
    assert.match(view(), /plugins.reload/);
  }
});

const serviceStubs = {
  useServices: () => ({
    authService: { session: {} },
    serverService: { server: { features$: { map: () => false } } },
    featureFlagService: { flags: { enable_editor_settings: {} } },
    userFeatureService: {},
    meetingSettingsService: {},
  }),
  useService: () => ({ session: {} }),
  useLiveData: value => value,
};

test('desktop settings omit the manager and badge while keeping named sections, and developer builds retain all tabs', async () => {
  for (const deployment of [true, false]) {
    const { settings, load } = await setup(deployment);
    const desktop = await load(
      '../../core/src/desktop/dialogs/setting/general-setting/index.tsx',
      {
        '@affine-ext/host': settings,
        '@toeverything/infra': serviceStubs,
        '@blocksuite/icons/rc': new Proxy({}, { get: () => blank }),
        ...omit(
          '@affine/core/modules/cloud/services/user-feature',
          '@affine/core/modules/feature-flag',
          '@affine/core/modules/media/services/meeting-settings',
          '../../../../modules/cloud',
          './about',
          './appearance',
          './backup',
          './billing',
          './editor',
          './experimental-features',
          './icons',
          './meetings',
          './notifications',
          './plans',
          './shortcuts'
        ),
      }
    );
    const tabs = result(desktop.useGeneralSettingList).filter(item =>
      item.key.startsWith('plugin:')
    );
    assert.deepEqual(
      tabs.map(item => item.key),
      deployment ? [key] : ['plugin:manage', legacy, key]
    );
    assert.equal(tabs[0].badge?.text, deployment ? undefined : '1');
    assert.match(
      render(desktop.GeneralSetting, { activeTab: key }),
      /fields-size/
    );
    const manager = render(desktop.GeneralSetting, {
      activeTab: 'plugin:manage',
    });
    if (deployment) assert.equal(manager, '');
    else assert.match(manager, /server-catalog/);
  }
});

test('mobile deep links to a hidden manager or an unregistered section fall back to regular settings', async () => {
  for (const deployment of [true, false]) {
    const { settings, targets, load, section } = await setup(deployment);
    const { SettingDialog } = await load(
      '../../core/src/mobile/dialogs/setting/index.tsx',
      {
        '@affine-ext/host': settings,
        '@toeverything/infra': serviceStubs,
        '@affine/core/components/plugin-view/settings-tab': targets,
        ...omit(
          '@affine/component',
          '@affine/core/modules/cloud',
          '@affine/core/modules/url',
          '@affine/core/utils/clipboard',
          './style.css',
          ...['ai', 'profile', 'sharing'].map(
            name =>
              '@affine/core/desktop/dialogs/setting/workspace-setting/preference/' +
              name
          )
        ),
        './swipe-dialog': { SwipeDialog: childrenOnly },
        './about': { AboutGroup: blank },
        './appearance': { AppearanceGroup: () => 'appearance-group' },
        './devices': { DevicesGroup: blank },
        './experimental': { ExperimentalFeatureSetting: blank },
        './group': { SettingGroup: childrenOnly },
        './others': { OthersGroup: blank },
        './others/delete-account': { DeleteAccount: blank },
        './row.layout': { RowLayout: blank },
        './subscription': { PlansGroup: blank },
        './user-profile': { UserProfile: blank },
        './user-usage': { UserUsage: blank },
      }
    );
    const page = activeTab =>
      render(SettingDialog, { activeTab, targetOnly: !!activeTab });
    const named = page(key);
    assert.match(named, /fields-size/);
    assert.doesNotMatch(named, /appearance-group|server-catalog|private/);
    if (deployment) {
      for (const tab of [undefined, 'plugin:manage', legacy]) {
        assert.match(page(tab), /appearance-group/);
        assert.doesNotMatch(
          page(tab),
          /server-catalog|automatic-slot|plugins.add|data-settings-target=/
        );
      }
      section.valid = () => false;
      assert.match(page(key), /appearance-group/);
      assert.doesNotMatch(page(key), /fields-size|data-settings-target=/);
    } else {
      assert.match(page(), /server-catalog/);
      assert.match(page('plugin:manage'), /server-catalog/);
      assert.match(page(legacy), /automatic-slot/);
    }
  }
});

test('desktop, sidebar and mobile plugin views receive a settings callback only in developer builds', async () => {
  for (const deployment of [true, false]) {
    const { load } = await setup(deployment);
    const seen = [];
    const { usePluginSettingsDialog } = await load(
      '../../core/src/components/plugin-view/index.tsx',
      {
        ...omit(
          '@affine/core/modules/cloud',
          '@affine/core/modules/dialogs',
          '@affine/core/modules/navigation',
          '@affine/core/modules/workbench',
          '@affine/core/modules/workbench/services/view',
          '@affine/core/modules/workspace',
          '@affine/core/utils',
          '@affine-ext/host',
          './uncover-page'
        ),
        '@toeverything/infra': {
          useService: () => ({ open: (...args) => seen.push(args) }),
        },
      }
    );
    const open = result(usePluginSettingsDialog);
    if (deployment) assert.equal(open, undefined);
    else {
      open();
      assert.deepEqual(seen, [['setting', { activeTab: 'plugin:manage' }]]);
    }
  }
});

test('chat tool results only direct developer builds to the plugin manager', async () => {
  for (const deployment of [true, false]) {
    const { host, load } = await setup(deployment);
    const { describePlugins } = await load(
      '../src/ai-plugins.ts',
      omit('./keybindings')
    );
    const entry = host.entries.get(owner);
    entry.manifest = {
      ...entry.manifest,
      contributes: { views: [], aiTools: [] },
    };
    entry.reason = 'See Settings > Plugins';
    entry.source.enabled = true;
    host.commandsOf = () => [];
    const check = reply => {
      if (deployment) {
        assert.match(reply.note, /deployment supplies/);
        assert.doesNotMatch(JSON.stringify(reply), /Settings|turn(ed)? it on/);
      } else {
        assert.match(reply.note, /Settings > Plugins/);
      }
    };
    for (const status of ['active', 'failed', 'blocked', 'disabled']) {
      entry.status = status;
      const reply = describePlugins(host, { plugin: owner });
      assert.equal(reply.plugins[0].id, owner);
      check(reply);
    }
    check(describePlugins(host, { plugin: 'missing' }));
    check(describePlugins(host, {}, true));
    host.entries.clear();
    check(describePlugins(host, {}));
  }
});
