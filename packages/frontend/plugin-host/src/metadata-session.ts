import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { CoreDocuments } from './core-documents';
import { sample } from './doc-catalog';
import type { DataContext } from './doc-handle';
import { services } from './doc-writes';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import type { Manifest } from './manifest';
import type { WorkspaceInfo } from './workspace';

export async function requireWorkspace(
  session: AccessSession,
  ...required: string[]
) {
  session.validate();
  if (session.core.local) return;
  const { access: snapshot } = scoped(
    session,
    await session.request(session.core.access.workspace)
  );
  // A guest can have Workspace.Read on a single shared page.
  if (
    ['Workspace_Read', 'Workspace_Sync', ...required].some(
      name => snapshot?.permissions?.[name] !== true
    )
  )
    throw denied();
}

export async function readyMetadata(
  session: AccessSession,
  docs: CoreDocuments,
  waitMs: number,
  extraTables: string[] = []
) {
  const reason = await sample(session, docs, waitMs, [
    ...session.core.storageIds,
    ...extraTables,
  ]);
  session.validate();
  if (reason === 'offline')
    throw new PluginError('offline', 'Reconnect to check this workspace');
  if (reason === 'error') throw unavailable();
  if (reason)
    throw new PluginError('busy', 'Wait for the workspace to finish syncing');
}

type Capability = Manifest['capabilities'][number];

/** Bound preparation and the final synchronous read or change to one open
 * workspace and personal storage table. Callers must also check target rights. */
export async function withMetadata<T>(
  data: DataContext,
  access: AccessContext,
  ws: WorkspaceInfo,
  additional: Capability | Capability[] | undefined,
  signal: AbortSignal | undefined,
  work: (
    session: AccessSession,
    docs: CoreDocuments,
    validate: () => void
  ) => Promise<T>
) {
  const session = openAccess(
    access,
    ws,
    [
      'notes.read',
      ...(Array.isArray(additional)
        ? additional
        : additional
          ? [additional]
          : []),
    ],
    signal,
    true
  );
  try {
    const docs = services(data, session.workspace);
    const owner = session.core.local ? '__local__' : session.account?.id;
    const validate = () => {
      session.validate();
      if (!owner || !docs.personalFavorites.matches(owner)) throw denied();
    };
    validate();
    await awaitTables(session.signal, async pending => {
      await Promise.all([session.core.ready(pending), docs.ready(pending)]);
    });
    await readyMetadata(session, docs, 5000);
    validate();
    return await work(session, docs, validate);
  } finally {
    session.dispose();
  }
}
