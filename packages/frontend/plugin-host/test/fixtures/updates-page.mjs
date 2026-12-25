import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Doc } from 'yjs';

import { Host } from '../../src/host';
import { PluginSettings } from '../../src/plugin-settings';
import {
  accountStorage,
  discoverSources,
  setSourceEnabled,
} from '../../src/startup';
import { connectUpdates } from '../../src/update-notices';
import { speak } from './updates-i18n.mjs';
import { connect } from './updates-runtime.mjs';

const safe = new URLSearchParams(location.search).has('safe');
const version = '0.27.5';
const storage = accountStorage();
const runtime = new Host({
  managementOnly: safe,
  platform: 'web',
  version,
  modules: {},
  storage,
  setEnabled: async (id, value, source) =>
    setSourceEnabled(storage, id, value, source),
});
connect(runtime, safe);
const { sources, withdrawn, account, server } = await discoverSources(
  'web',
  storage,
  runtime.errors,
  { version, saved: safe }
);
runtime.account = account;
runtime.server = server;
await runtime.load(sources, withdrawn);
if (!safe) {
  await runtime.start();
  runtime.binding.set({
    id: 'updates',
    flavour: 'local',
    rootYDoc: new Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
}
const settings = createRoot(document.querySelector('main'));
const open = () => settings.render(createElement(PluginSettings));
if (!safe) {
  connectUpdates(runtime, open);
}
if (location.hash || safe) {
  open();
}
Object.assign(window, { runtime, speak, ready: true });
