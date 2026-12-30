// Every module that the web and mobile apps configure, with the services that
// internals plugins receive. core-services.test.mjs resolves one in the other.
export { configureMobileModules } from '../../core/src/mobile/modules';
export { configureCommonModules } from '../../core/src/modules';
export { EditorSettingProvider } from '../../core/src/modules/editor-setting/provider/editor-setting-provider';
export { configureLocalStorageStateStorageImpls } from '../../core/src/modules/storage';
export { configureBrowserWorkbenchModule } from '../../core/src/modules/workbench';
export { WorkspaceScope } from '../../core/src/modules/workspace';
export { WorkspaceEngineService } from '../../core/src/modules/workspace/services/engine';
export { coreScopes, coreServices } from '../src/core-services';
export {
  createIdentifier,
  Framework,
  Scope,
  Service,
} from '@toeverything/infra';
