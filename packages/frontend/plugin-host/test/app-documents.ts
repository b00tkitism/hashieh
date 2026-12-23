// The app's graph with real notes and storage, for documents-fixture.mjs.
export {
  IndexedDBDocStorage,
  IndexedDBDocSyncStorage,
} from '../../../common/nbstore/src/impls/idb';
export { StoreClient } from '../../../common/nbstore/src/worker/client';
export { StoreConsumer } from '../../../common/nbstore/src/worker/store';
export { DefaultServerService } from '../../core/src/modules/cloud/services/default-server';
export { WorkspaceServerService } from '../../core/src/modules/cloud/services/workspace-server';
export { CollectionStore } from '../../core/src/modules/collection/stores/collection';
export { WorkspaceDBService } from '../../core/src/modules/db/services/db';
export { DocsService } from '../../core/src/modules/doc';
export { FavoriteService } from '../../core/src/modules/favorite/services/favorite';
export { JournalService } from '../../core/src/modules/journal/services/journal';
export { TemplateDocService } from '../../core/src/modules/template-doc';
export { WorkbenchService } from '../../core/src/modules/workbench';
export { workspaceMetadataKey } from '../../core/src/modules/workspace/metadata';
export { WorkspaceRepositoryService } from '../../core/src/modules/workspace/services/repo';
export { WorkspaceService } from '../../core/src/modules/workspace/services/workspace';
export { WorkspacesService } from '../../core/src/modules/workspace/services/workspaces';
export { documentServices } from '../src/core-documents';
export { organisationServices } from '../src/core-organisation';
export { coreUserData, userDataServices } from '../src/core-user-data';
export { connectWorkspaces } from '../src/known-workspaces';
export { bindNavigation } from '../src/navigation';
export * from './core-services';
export { DatabaseBlockDataSource } from '@blocksuite/affine/blocks/database';
export { LiveData } from '@toeverything/infra';
export { OpClient, OpConsumer } from '@toeverything/infra/op';
