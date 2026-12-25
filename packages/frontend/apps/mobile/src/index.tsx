import './setup';

import { Telemetry } from '@affine/core/components/telemetry';
import { bootPluginHost } from '@affine-ext/host';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

async function mountApp() {
  await bootPluginHost('mobile');
  // As on the desktop page: the app comes with the first files, not with some
  // two hundred small ones after them.
  const { App } = await import(/* webpackMode: "eager" */ './app');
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
  // js/global-error-handler.js shows a sentence instead of an empty page.
  window.dispatchEvent(new Event('app-start-failed'));
});
