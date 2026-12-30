import type { ServerMember, User } from './core-organisation';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { copy } from './json';
import { organisation, remoteError, waitFor } from './organisation-shared';
import type { WorkspaceInfo } from './workspace';

export type { User };

const address = /[^\s@]+@[^\s@]+\.[^\s@]+/g;

/** People data never carries an address, also not as somebody's name. */
export function person({ id, name, avatarUrl }: User): User {
  return {
    id,
    name: name.replace(address, match => match.slice(0, match.indexOf('@'))),
    ...(avatarUrl && { avatarUrl }),
  };
}

type MemberOptions = {
  query?: string;
  limit?: number;
  signal?: AbortSignal;
};

const most = 1000;

export function membersAPI(context: DataContext) {
  const { binding, check } = context;
  return async (
    ws: WorkspaceInfo,
    { query = '', limit = 100, signal }: MemberOptions = {}
  ): Promise<User[]> => {
    check('members.read');
    const workspace = binding.require(ws);
    if (
      typeof query !== 'string' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > most
    ) {
      throw new PluginError('invalid', `limit must be from 1 to ${most}`);
    }
    const core = organisation(context, workspace);
    if (core.local || workspace.openOptions?.isSharedMode) {
      return [];
    }
    // Matched here: the server also matches addresses, which would tell them.
    const wanted = query.trim().toLocaleLowerCase();
    const { pageSize } = core.people;
    const found = new Map<string, User>();
    for (let skip = 0; found.size < limit; skip += pageSize) {
      const page: ServerMember[] = await waitFor(
        context,
        async inner => {
          try {
            return await core.people.members(skip, pageSize, inner);
          } catch (error) {
            throw remoteError(error);
          }
        },
        signal
      );
      for (const member of page) {
        const shown = person(member);
        if (
          member.accepted &&
          found.size < limit &&
          shown.name.toLocaleLowerCase().includes(wanted)
        ) {
          found.set(shown.id, shown);
        }
      }
      if (page.length < pageSize) {
        break;
      }
    }
    return [...found.values()];
  };
}

export function userAPI(context: DataContext) {
  const { binding, lifetime, check } = context;

  const current = (): User | undefined => {
    const { workspace } = binding;
    const me = workspace && organisation(context, workspace).people.me();
    return me && person(me);
  };

  return {
    current(): User | undefined {
      check();
      return current();
    },
    onDidChange(callback: (user: User | undefined) => void) {
      check();
      const notify = lifetime.timed('event:user', callback);
      let last = JSON.stringify(current());
      let active = true;
      let account: (() => void) | undefined;
      const compare = () => {
        if (!active || lifetime.disposed) {
          return;
        }
        const next = current();
        const key = JSON.stringify(next);
        if (key !== last) {
          last = key;
          notify(next && copy(next));
        }
      };
      const follow = () => {
        account?.();
        const { workspace } = binding;
        account =
          workspace &&
          organisation(context, workspace).people.watchMe(() =>
            // It says so while the workspace is still being put together.
            queueMicrotask(compare)
          );
        compare();
      };
      const stops = [
        binding.opened.subscribe(follow),
        binding.closed.subscribe(follow),
      ];
      follow();
      return lifetime.add(() => {
        active = false;
        account?.();
        stops.forEach(stop => stop());
      }, 'event:user');
    },
  };
}
