import { type AccessContext, denied, openAccess } from './access-session';
import type { CoreOrganisation } from './core-organisation';
import type { DataContext } from './doc-handle';
import { authorizeShared, whenSaved } from './doc-writes';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import type { Workspace, WorkspaceInfo } from './workspace';

/**
 * A new organization edit binds to this account and grant, and takes a
 * current answer before changing shared data. Keep the actual edit synchronous.
 * After that point it belongs to the app, even if the caller goes away.
 */
export async function editOrganisation<T>(
  context: DataContext,
  access: AccessContext,
  ws: WorkspaceInfo,
  write: (core: CoreOrganisation, workspace: Workspace) => T,
  options: { signal?: AbortSignal; readDoc?: string } = {}
): Promise<T> {
  const { binding } = context;
  const session = openAccess(
    access,
    ws,
    ['workspace.write'],
    options.signal,
    true
  );
  const { workspace, core, signal } = session;
  try {
    await awaitTables(signal, pending => core.ready(pending));
    session.validate();
    if (core.local) {
      await authorizeShared(context, ws, signal);
    } else {
      const answers = await session.request(() =>
        Promise.all([
          binding.permission?.(workspace, 'Doc_Update', workspace.id, 'fresh'),
          options.readDoc === undefined
            ? true
            : binding.docReadPermission?.(workspace, options.readDoc),
        ])
      );
      if (answers.includes(false)) throw denied();
      if (answers.some(value => value !== true))
        throw new PluginError(
          'offline',
          'Reconnect to confirm workspace access'
        );
    }
    session.validate();
    // A surviving direct read permission is insufficient after a role loss.
    if (!binding.canWriteWorkspace) throw denied();
    const result = write(core, workspace);
    await whenSaved(context, workspace, core.storageIds);
    session.validate();
    return result;
  } finally {
    session.dispose();
  }
}
