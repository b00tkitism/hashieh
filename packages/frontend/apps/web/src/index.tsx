import './setup';

import { Telemetry } from '@affine/core/components/telemetry';
import { bootPluginHost } from '@affine-ext/host';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

async function mountApp() {
  await bootPluginHost('web');
  // Download the app with the initial scripts. Evaluation still waits for
  // plugin configuration, including when the catalog comes from the network.
  const { App } = await import(/* webpackMode: "eager" */ './app');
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
  // js/global-error-handler.js shows a sentence instead of an empty page.
  window.dispatchEvent(new Event('app-start-failed'));
});
