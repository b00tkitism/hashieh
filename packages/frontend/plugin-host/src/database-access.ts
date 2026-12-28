import type { Store } from '@blocksuite/affine/store';
import type * as Y from 'yjs';

import { blockAccess } from './block-access';
import { databaseAPI } from './database';
import { type DataContext, documentHandle } from './doc-handle';
import { PluginError } from './errors';

type Database = ReturnType<typeof databaseAPI>;
type Context = Pick<
  DataContext,
  'binding' | 'check' | 'id' | 'lifetime' | 'mayWrite'
> &
  Required<Pick<DataContext, 'contributions'>>;

/** What the cells and views of a plugin get from a database on screen. */
export function databaseAccess(context: Context) {
  const { binding, contributions, lifetime, mayWrite } = context;
  const refuse = () => {
    throw new PluginError('invalid', 'Use transact');
  };
  return {
    lifetime,
    binding,
    open(store: Store, blockId: string) {
      const blocks = store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
      const access = blockAccess(
        blocks,
        write => write && refuse(),
        () => undefined
      );
      return {
        docId: store.id,
        blockId,
        blocks,
        reading: databaseAPI(
          {
            types: contributions.database,
            access,
            deleteBlock: refuse,
            onDidChange: refuse,
          },
          blockId
        ),
        canWrite: () => !store.readonly && mayWrite(),
        /** With the checks and the Undo step of `DocHandle.transact`. */
        transact<T>(fn: (database: Database) => T): T {
          lifetime.assertActive();
          if (store.readonly) {
            throw new PluginError('read_only', 'Read-only document');
          }
          const { workspace } = binding;
          const bound =
            workspace && binding.bindDocument(workspace, store.id, lifetime);
          // A preview shows a copy.
          if (bound?.document.spaceDoc !== store.spaceDoc) {
            throw new PluginError('read_only', 'This copy cannot be changed');
          }
          const handle = documentHandle(
            {
              ...context,
              writer: true,
              authorizations: new WeakMap(),
              writers: new WeakMap(),
              files: new Map(),
            },
            store.id,
            bound,
            undefined,
            () => {}
          );
          try {
            let result: T | undefined;
            handle.transact(() => {
              result = fn(handle.database(blockId));
              return result;
            });
            return result as T;
          } finally {
            handle.dispose();
          }
        },
      };
    },
  };
}
export type DatabaseOwner = ReturnType<typeof databaseAccess>;
