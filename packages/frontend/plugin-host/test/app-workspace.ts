// The app's own workspace and the store behind it, which answers from a worker.
export { DocFrontend } from '../../../common/nbstore/src/frontend/doc';
export {
  IndexedDBDocStorage,
  IndexedDBDocSyncStorage,
} from '../../../common/nbstore/src/impls/idb';
export { StoreClient } from '../../../common/nbstore/src/worker/client';
export { StoreConsumer } from '../../../common/nbstore/src/worker/store';
export { WorkspaceImpl } from '../../core/src/modules/workspace/impls/workspace';
export { OpClient, OpConsumer } from '@toeverything/infra/op';
export { BehaviorSubject } from 'rxjs';
