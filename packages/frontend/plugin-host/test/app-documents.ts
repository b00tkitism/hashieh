// The app's graph with real notes and storage, for documents-fixture.mjs.
export {
  IndexedDBDocStorage,
  IndexedDBDocSyncStorage,
} from '../../../common/nbstore/src/impls/idb';
export { StoreClient } from '../../../common/nbstore/src/worker/client';
export { StoreConsumer } from '../../../common/nbstore/src/worker/store';
export { WorkspaceServerService } from '../../core/src/modules/cloud/services/workspace-server';
export { WorkspaceDBService } from '../../core/src/modules/db/services/db';
export { DocsService } from '../../core/src/modules/doc';
export { FavoriteService } from '../../core/src/modules/favorite/services/favorite';
export { WorkbenchService } from '../../core/src/modules/workbench';
export { workspaceMetadataKey } from '../../core/src/modules/workspace/metadata';
export { WorkspaceRepositoryService } from '../../core/src/modules/workspace/services/repo';
export { WorkspaceService } from '../../core/src/modules/workspace/services/workspace';
export { documentServices } from '../src/core-documents';
export { bindNavigation } from '../src/navigation';
export * from './core-services';
export { OpClient, OpConsumer } from '@toeverything/infra/op';
