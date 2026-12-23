import {
  removeBlockData,
  replaceBlockData,
  restoreBlockData,
  snapshotMiddleware,
} from '@affine-ext/host/snapshot';
import type { BlockStdScope } from '@blocksuite/std';
import { type Store, transferHooks } from '@blocksuite/store';

const cards = 'ext:org.example.cards';

/** Install the same transfer hooks as the extension host at startup. */
export function installRecords(std: BlockStdScope) {
  const { store } = std;
  const { spaceDoc } = store;
  const middleware = snapshotMiddleware();
  const mounted = snapshotMiddleware(spaceDoc);
  // The host brings new record roots into undo before Yjs reads its scope.
  const scope = () => {
    for (const key of spaceDoc.share.keys()) {
      if (key.startsWith('ext:')) {
        store.history.undoManager.addToScope(spaceDoc.getMap(key));
      }
    }
  };
  transferHooks.beforeDelete.add(removeBlockData);
  transferHooks.beforeReplace.add(replaceBlockData);
  transferHooks.afterCopy.add(replaceBlockData);
  transferHooks.afterRebuild.add(restoreBlockData);
  transferHooks.snapshots.add(middleware);
  std.clipboard.use(mounted);
  spaceDoc.on('beforeObserverCalls', scope);
  return () => {
    transferHooks.beforeDelete.delete(removeBlockData);
    transferHooks.beforeReplace.delete(replaceBlockData);
    transferHooks.afterCopy.delete(replaceBlockData);
    transferHooks.afterRebuild.delete(restoreBlockData);
    transferHooks.snapshots.delete(middleware);
    std.clipboard.unuse(mounted);
    spaceDoc.off('beforeObserverCalls', scope);
  };
}

export function setRecord(store: Store, id: string, value: unknown) {
  store.transact(() =>
    store.spaceDoc.getMap(`${cards}:${id}`).set('question', value)
  );
}

export function getRecord(store: Store, id: string) {
  return store.spaceDoc.getMap(`${cards}:${id}`).get('question');
}
