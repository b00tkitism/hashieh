export { useAIDraft } from './hooks/use-draft';
export { AIButtonProvider } from './provider/ai-button';
export { AIButtonService } from './services/ai-button';
export { type AIDraft, AIDraftService } from './services/ai-draft';
export { AIModelService } from './services/models';
export {
  type AIToolsConfig,
  AIToolsConfigService,
} from './services/tools-config';

import type { Framework } from '@toeverything/infra';

import {
  GraphQLService,
  ServerScope,
  ServerService,
  SubscriptionService,
} from '../cloud';
import { DesktopApiService } from '../desktop-api';
import { FeatureFlagService } from '../feature-flag';
import { CacheStorage, GlobalStateService } from '../storage';
import { AIButtonProvider } from './provider/ai-button';
import { AIButtonService } from './services/ai-button';
import { AIDraftService } from './services/ai-draft';
import { AIDraftStorage } from './services/ai-draft-storage';
import { AIPendingStorage } from './services/ai-pending-storage';
import { AIModelService } from './services/models';
import { AIPlaygroundService } from './services/playground';
import { AIReasoningService } from './services/reasoning';
import { AIToolsConfigService } from './services/tools-config';

export const configureAIButtonModule = (framework: Framework) => {
  framework.service(AIButtonService, container => {
    return new AIButtonService(container.getOptional(AIButtonProvider));
  });
};

export function configureAIReasoningModule(framework: Framework) {
  framework.service(AIReasoningService, [GlobalStateService]);
}

export function configureAIPlaygroundModule(framework: Framework) {
  framework.service(AIPlaygroundService, [FeatureFlagService]);
}

export function configureAIDraftModule(framework: Framework) {
  framework.service(AIDraftStorage, () => new AIDraftStorage());
  framework.service(AIPendingStorage, container => {
    // Closing a desktop window or quitting never raises `beforeunload`.
    const desktop = container.getOptional(DesktopApiService);
    return new AIPendingStorage(
      undefined,
      desktop
        ? unsaved => {
            desktop.handler.ui.setUnsavedWork(unsaved).catch(console.error);
          }
        : undefined
    );
  });
  framework
    .scope(ServerScope)
    .service(AIDraftService, [
      AIDraftStorage,
      ServerService,
      GlobalStateService,
      CacheStorage,
      AIPendingStorage,
    ]);
}

export function configureAIToolsConfigModule(framework: Framework) {
  framework.service(AIToolsConfigService, [GlobalStateService]);
}

export function configureAIModelModule(framework: Framework) {
  framework
    .scope(ServerScope)
    .service(AIModelService, [
      GlobalStateService,
      GraphQLService,
      SubscriptionService,
      ServerService,
    ]);
}
