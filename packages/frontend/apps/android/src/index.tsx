import './setup';

import { Telemetry } from '@affine/core/components/telemetry';
import { bindNativeDBApis } from '@affine/nbstore/sqlite';
import { bootPluginHost } from '@affine-ext/host';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { NbStoreNativeDBApis } from './plugins/nbstore';
import { pluginClient } from './plugins/plugin-client';

bindNativeDBApis(NbStoreNativeDBApis);

async function mountApp() {
  await bootPluginHost('android', pluginClient);
  const { App } = await import('./app');
  // oxlint-disable-next-line no-non-null-assertion
  const root = document.getElementById('app')!;
  createRoot(root).render(
    <StrictMode>
      <Telemetry />
      <App />
    </StrictMode>
  );
}

mountApp().catch(err => {
  console.error('Failed to bootstrap app', err);
});
