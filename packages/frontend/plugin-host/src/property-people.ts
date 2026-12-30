import { type AccessSession, denied, unavailable } from './access-session';
import { PluginError } from './errors';
import { requireWorkspace } from './metadata-session';
import { activeMember } from './people-picker';

/** Protect a member reference during any other outstanding work, including
 * native collection queries, permission probes and local persistence. */
export async function watchPropertyPeople(session: AccessSession) {
  if (session.core.local) throw unavailable();
  let stop: (() => void) | undefined;
  let failure: PluginError | undefined;
  const check = () => {
    session.validate();
    if (failure) throw failure;
  };
  try {
    await session.request(
      () =>
        new Promise<void>(ready => {
          const end = (error: PluginError) => {
            failure = error;
            ready();
          };
          stop = session.core.access.watchAccess(
            'workspace.members.changed',
            () => end(new PluginError('stale', 'Membership changed')),
            () => end(denied()),
            {
              ready,
              offline: () =>
                end(
                  new PluginError('offline', 'Reconnect to confirm membership')
                ),
              quotaChanged: () => {},
            }
          );
        })
    );
    check();
    const verify = async (ids: readonly string[]) => {
      check();
      if (ids.length > 32)
        throw new PluginError('limit', 'Check at most 32 people');
      await requireWorkspace(session, 'Workspace_Users_Read');
      check();
      for (let i = 0; i < ids.length; i += 4) {
        const members = await Promise.all(
          ids.slice(i, i + 4).map(id => activeMember(session, id))
        );
        check();
        if (members.some(m => !m)) return false;
      }
      return true;
    };
    return { check, verify, dispose: () => stop?.() };
  } catch (error) {
    stop?.();
    throw error;
  }
}
