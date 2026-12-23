// Real storages, crawler and index, so that queries see what the app stores.
export {
  IndexedDBDocStorage,
  IndexedDBIndexerStorage,
  IndexedDBIndexerSyncStorage,
} from '../../../common/nbstore/src/impls/idb';
export { bindNativeDBApis } from '../../../common/nbstore/src/impls/sqlite/db';
export { SqliteIndexerStorage } from '../../../common/nbstore/src/impls/sqlite/indexer';
export { IndexerSyncImpl } from '../../../common/nbstore/src/sync/indexer';
export * from '../src/search-query';
