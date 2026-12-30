import type { WorkspacePeopleQuery } from '@affine/realtime';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import type { Host } from './host';
import { abortable } from './lifetime';
import { person, type User } from './people';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const read = ['members.read'] as const;
const picking = new WeakSet<Host>();
type Options = { signal?: AbortSignal };
type Search = Options & { query?: string; after?: string; limit?: number };

function memberId(id: string) {
  if (!validId(id)) throw new PluginError('invalid', 'Expected a member ID');
  return id;
}

function filter({ query = '', after, limit = 20 }: Search) {
  if (
    typeof query !== 'string' ||
    query.length > 128 ||
    query.includes('\0') ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    throw new PluginError(
      'invalid',
      'Expected a name up to 128 characters and a limit of 1 to 50'
    );
  return {
    query: query.trim(),
    take: limit,
    ...(after !== undefined && { after: memberId(after) }),
  };
}

async function people(
  session: AccessSession,
  query: WorkspacePeopleQuery,
  external?: AbortSignal
) {
  const page = scoped(
    session,
    await session.request(inner => {
      const signal = external ? AbortSignal.any([inner, external]) : inner;
      signal.throwIfAborted();
      return abortable(signal, session.core.access.people(query, signal));
    })
  );
  external?.throwIfAborted();
  const exact = 'memberId' in query;
  const limit = exact ? 1 : query.take;
  if (
    !Array.isArray(page.members) ||
    page.members.length > limit ||
    typeof page.hasMore !== 'boolean' ||
    (page.hasMore && (exact || page.members.length !== limit))
  )
    throw unavailable();
  const ids = new Set<string>();
  if (!exact && query.after) ids.add(query.after);
  const items = page.members.map(row => {
    if (
      !row ||
      !validId(row.id) ||
      ids.has(row.id) ||
      (exact && row.id !== query.memberId) ||
      typeof row.name !== 'string' ||
      !row.name.trim() ||
      (row.avatarUrl != null && typeof row.avatarUrl !== 'string')
    )
      throw unavailable();
    ids.add(row.id);
    return person({
      id: row.id,
      name: row.name,
      avatarUrl: row.avatarUrl ?? undefined,
    });
  });
  return {
    items,
    ...(page.hasMore && { nextAfter: items[items.length - 1].id }),
  };
}

/** Unknown, invited, disabled and departed users all get the same answer.
 * A transport or authorization failure is never interpreted as a departure. */
export async function activeMember(session: AccessSession, id: string) {
  const { items } = await people(session, { memberId: memberId(id) });
  return items[0] as User | undefined;
}

function same(expected: User | undefined, actual: User) {
  return (
    expected?.id === actual.id &&
    expected.name === actual.name &&
    expected.avatarUrl === actual.avatarUrl
  );
}

export function peopleAPI(context: AccessContext) {
  const { host, entry } = context;
  return {
    async search(ws: WorkspaceInfo, options?: Search) {
      const query = filter(options ?? {});
      return readAccess(context, ws, read, options?.signal, session =>
        people(session, query)
      );
    },
    async resolve(ws: WorkspaceInfo, id: string, options?: Options) {
      return readAccess(context, ws, read, options?.signal, async session => {
        const member = await activeMember(session, id);
        return member
          ? { status: 'member' as const, ...member }
          : { status: 'unavailable' as const, id };
      });
    },
    async pick(ws: WorkspaceInfo, options?: Options) {
      if (picking.has(host))
        throw new PluginError('busy', 'A member picker is open');
      const end = new AbortController();
      const signal = options?.signal
        ? AbortSignal.any([end.signal, options.signal])
        : end.signal;
      const session = openAccess(context, ws, read, signal);
      picking.add(host);
      const { access } = session.core;
      const offline = () =>
        end.abort(new PluginError('offline', 'Reconnect to select a member'));
      const reset = () => end.abort(stale());
      let close: (() => void) | undefined;
      let stop: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let shown: User[] = [];
      let generation = 0;
      try {
        globalThis.addEventListener?.('offline', offline);
        await session.request(
          () =>
            new Promise<void>(ready => {
              stop = access.watchAccess(
                'workspace.members.changed',
                reset,
                () => end.abort(denied()),
                { ready, offline }
              );
            })
        );
        // Verify the live account before rendering and periodically recheck
        // while idle, including when a membership event was missed.
        const check = async () => {
          const { access: current } = scoped(
            session,
            await session.request(access.workspace)
          );
          if (
            current?.permissions?.Workspace_Read !== true ||
            current.permissions.Workspace_Users_Read !== true
          )
            throw denied();
          session.validate();
          timer = setTimeout(() => {
            check().catch(error => end.abort(error));
          }, 15000);
        };
        await check();
        session.validate();
        const choice = new Promise<User | null>((resolve, reject) => {
          const { name, id } = entry.manifest;
          close = access.pickMember(
            {
              requester: { name, id },
              async search(query, after, signal) {
                const token = ++generation;
                shown = [];
                try {
                  const page = await people(
                    session,
                    filter({ query, after, limit: 8 }),
                    signal
                  );
                  session.validate();
                  if (token !== generation || signal.aborted) throw stale();
                  shown = page.items.map(item => ({ ...item }));
                  return page;
                } catch (error) {
                  if (token === generation && !signal.aborted) end.abort(error);
                  throw error;
                }
              },
            },
            resolve
          );
          if (!close)
            reject(new PluginError('busy', 'A member picker is open'));
        });
        const selected = await abortable(session.signal, choice);
        session.validate();
        if (!selected) return { status: 'cancelled' as const };
        if (!shown.some(user => same(user, selected))) throw stale();
        const member = await activeMember(session, selected.id);
        session.validate();
        if (!member || !same(member, selected)) throw stale();
        return { status: 'member' as const, ...member };
      } catch (error) {
        session.validate();
        if (error instanceof PluginError) throw error;
        throw unavailable();
      } finally {
        end.abort();
        clearTimeout(timer);
        globalThis.removeEventListener?.('offline', offline);
        stop?.();
        session.dispose();
        picking.delete(host);
        close?.();
      }
    },
  };
}
