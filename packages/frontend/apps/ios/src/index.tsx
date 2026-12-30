import './setup';
import '@affine/component/theme';
import '@affine/core/mobile/styles/mobile.css';

import { Telemetry } from '@affine/core/components/telemetry';
import { bindNativeDBApis } from '@affine/nbstore/sqlite';
import { bootPluginHost } from '@affine-ext/host';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { NbStoreNativeDBApis } from './plugins/nbstore';
import { pluginClient } from './plugins/plugin-client';

bindNativeDBApis(NbStoreNativeDBApis);

async function mountApp() {
  await bootPluginHost('ios', pluginClient);
  const { App } = await import('./app');
  // oxlint-disable-next-line typescript/no-non-null-assertion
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
