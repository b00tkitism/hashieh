import { configurePluginHostModule } from '@affine-ext/host';

import { setupEvents } from './events';
import { setupModules } from './modules';
import { setupPowerSourceStore } from './power';
import { setupStoreManager } from './store-manager';

export function setupEffects() {
  const { framework } = setupModules();
  setupStoreManager(framework);
  configurePluginHostModule(framework);
  // The provider from setupModules() misses event handlers that plugins add.
  const frameworkProvider = framework.provider();
  setupEvents(frameworkProvider);
  setupPowerSourceStore();
  return { framework, frameworkProvider };
}

export { useIsOnBattery } from './power';
