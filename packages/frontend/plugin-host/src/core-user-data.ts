import type * as Y from 'yjs';

import {
  AuthService,
  WorkspaceServerService,
} from '../../core/src/modules/cloud';
import { WorkspaceDBService } from '../../core/src/modules/db';
import { affineWorkspace } from './affine-workspace';
import type { Workspace } from './workspace';

export type UserData = {
  /** Undefined while nobody is signed in to the server of the workspace. */
  current(): Y.Doc | undefined;
  /** Another account signed in, or this one signed out. */
  onDidChange(changed: () => void): () => void;
};

/**
 * The document in which the app keeps the settings of one account for one
 * workspace. The server lets nobody else read or write it, whatever their role
 * is. It knows the names of these documents and refuses others, so plugins
 * cannot have one of their own.
 */
export function coreUserData(source: Workspace): UserData {
  const { scope, flavour } = affineWorkspace(source);
  const local = flavour === 'local';
  const server = () => scope.get(WorkspaceServerService);
  const account = () =>
    server().server?.scope.get(AuthService).session.account$;
  return {
    current() {
      // Published pages do not even load it.
      if (source.openOptions?.isSharedMode) {
        return undefined;
      }
      // Without an account, the app writes to a document that never syncs.
      const user = local ? '__local__' : account()?.value?.id;
      if (!user) {
        return undefined;
      }
      const database = scope.get(WorkspaceDBService);
      const { storageDocId } = database.userdataDB(user).settings.props;
      return database.tableDocs.get(storageDocId);
    },
    onDidChange(changed) {
      if (local) {
        return () => {};
      }
      let user: { unsubscribe(): void } | undefined;
      const servers = server().server$.subscribe(() => {
        user?.unsubscribe();
        user = account()?.subscribe(changed);
      });
      return () => {
        servers.unsubscribe();
        user?.unsubscribe();
      };
    },
  };
}

export function userDataServices() {
  const known = new WeakMap<Workspace, UserData>();
  return (workspace: Workspace) => {
    const services = known.get(workspace) ?? coreUserData(workspace);
    known.set(workspace, services);
    return services;
  };
}
