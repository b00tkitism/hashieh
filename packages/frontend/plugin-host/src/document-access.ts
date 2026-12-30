import type {
  AccessRole,
  DirectGrantChange,
  DocumentGrantPerson,
  DocumentGrantReview,
  EffectiveDocumentAccess,
  GrantRole,
} from '@affine/realtime';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  observeAccess,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { PluginError } from './errors';
import { person } from './people';
import { isDenied } from './read-permission';
import { checkId, checkReview, reviewedNote, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const actions = {
  'Doc.Read': 'read',
  'Doc.Copy': 'copy',
  'Doc.Properties.Read': 'readProperties',
  'Doc.Comments.Read': 'readComments',
  'Doc.Users.Read': 'readGrants',
  'Doc.Duplicate': 'duplicate',
  'Doc.History.Read': 'readHistory',
  'Doc.Comments.Create': 'comment',
  'Doc.Properties.Update': 'updateProperties',
  'Doc.Update': 'edit',
  'Doc.Analytics.Read': 'readAnalytics',
  'Doc.Analytics.Viewers.Read': 'readViewers',
  'Doc.Publish': 'publish',
  'Doc.Unpublish': 'unpublish',
  'Doc.Trash': 'trash',
  'Doc.Restore': 'restore',
  'Doc.Delete': 'delete',
  'Doc.Users.Manage': 'manageGrants',
  'Doc.Comments.Moderate': 'moderateComments',
  'Doc.TransferOwner': 'transferOwnership',
  'Doc.Preview': 'preview',
} as const;

type Options = { signal?: AbortSignal };
type RoleChange = DirectGrantChange['action'];
const read = ['members.read', 'grants.read'] as const;
const outcomes = {
  grant: 'granted',
  change: 'changed',
  revoke: 'revoked',
} as const;

function writable(value: unknown): value is GrantRole {
  return (
    value === 'reader' ||
    value === 'commenter' ||
    value === 'editor' ||
    value === 'manager'
  );
}

function role(value: unknown): AccessRole {
  if (
    writable(value) ||
    value === 'none' ||
    value === 'owner' ||
    value === 'external'
  )
    return value;
  throw unavailable();
}

function rights(value: EffectiveDocumentAccess) {
  const name = role(value?.role);
  if (
    !Array.isArray(value.allowed) ||
    value.allowed.length > 64 ||
    value.allowed.some(key => typeof key !== 'string')
  )
    throw unavailable();
  const allowed = Object.entries(actions).flatMap(([key, action]) =>
    value.allowed.includes(key) ? [action] : []
  );
  if ((name === 'none') === allowed.includes('read')) throw unavailable();
  return { role: name, allowed };
}

function recipient(row: DocumentGrantPerson) {
  if (
    !validId(row?.id) ||
    typeof row.name !== 'string' ||
    row.name.length > 4096 ||
    typeof row.member !== 'boolean' ||
    typeof row.available !== 'boolean'
  )
    throw unavailable();
  return {
    ...person({ id: row.id, name: row.name }),
    member: row.member,
    available: row.available,
    direct: row.direct === null ? null : role(row.direct),
    effective: rights(row.effective),
  };
}

function effect(review: DocumentGrantReview, change: DirectGrantChange) {
  if (
    review.action !== change.action ||
    review.role !== change.role ||
    review.target?.id !== change.targetUserId
  )
    throw unavailable();
  const target = recipient(review.target);
  const proposed = rights(review.proposed);
  if (
    target.direct === 'owner' ||
    (change.action === 'grant') !== (target.direct === null) ||
    target.direct === change.role
  )
    throw stale();
  if (
    (change.action === 'grant' && !target.member) ||
    (change.action !== 'revoke' && !target.available)
  )
    throw denied();
  const ifReactivated =
    review.ifReactivated === null ? null : rights(review.ifReactivated);
  if (
    target.available !== (ifReactivated === null) ||
    (!target.available &&
      (target.effective.role !== 'none' || proposed.role !== 'none'))
  )
    throw unavailable();
  return { target, proposed, ifReactivated };
}

export function documentAccessAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { binding } = context.host;

  async function page(
    session: AccessSession,
    id: string,
    after: string | undefined,
    limit: number
  ) {
    if (isDenied(binding, session.workspace, id)) throw denied();
    const response = scoped(
      session,
      await session.request(signal =>
        session.core.access.documentAccess(id, after, limit, signal)
      )
    );
    if (isDenied(binding, session.workspace, id)) throw denied();
    const { items, defaults, nextAfter } = response;
    if (
      response.docId !== id ||
      !Array.isArray(items) ||
      items.length > limit ||
      !defaults
    )
      throw unavailable();
    const seen = new Set([after]);
    const people = items.map(item => {
      const user = recipient(item);
      if (seen.has(user.id)) throw unavailable();
      seen.add(user.id);
      return user;
    });
    if (
      nextAfter !== null &&
      (!validId(nextAfter) ||
        people.length !== limit ||
        people.at(-1)?.id !== nextAfter)
    )
      throw unavailable();
    return {
      defaults: {
        workspace: role(defaults.workspace),
        note: defaults.note === null ? null : role(defaults.note),
        member: rights(defaults.member),
        public: rights(defaults.public),
      },
      items: people,
      ...(nextAfter === null ? {} : { nextAfter }),
    };
  }

  async function request<A extends RoleChange>(
    ws: WorkspaceInfo,
    id: string,
    targetUserId: string,
    action: A,
    next: GrantRole | null,
    options?: Options
  ): Promise<(typeof outcomes)[A] | 'cancelled'> {
    checkId(ws, id);
    if (!validId(targetUserId))
      throw new PluginError('invalid', 'Expected a person ID');
    if (action !== 'revoke' && !writable(next))
      throw new PluginError('invalid', 'Expected a direct note role');
    const change = { targetUserId, action, role: next };
    const session = openAccess(
      context,
      ws,
      [...read, 'grants.manage'],
      options?.signal
    );
    const { access } = session.core;
    let note: Awaited<ReturnType<typeof reviewedNote>> | undefined;
    try {
      return await confirmedChange(context, session, confirm, async () => {
        const selected = await reviewedNote(context, session, id);
        note = selected;
        if (selected.doc.trashedAt !== undefined && action !== 'revoke')
          throw stale();
        const authorize = async (previous?: DocumentGrantReview) => {
          selected.validate();
          const response = await session.request(signal =>
            access.reviewGrant(id, change, signal)
          );
          selected.validate();
          const review = checkReview(session, selected, response, previous);
          const outcome = effect(review, change);
          if (
            selected.doc.trashedAt !== undefined &&
            outcome.proposed.allowed.some(
              key => !outcome.target.effective.allowed.includes(key)
            )
          )
            throw stale();
          if (
            previous &&
            (previous.target.name !== review.target.name ||
              JSON.stringify(outcome) !==
                JSON.stringify(effect(previous, change)))
          )
            throw stale();
          return { review, outcome };
        };
        const {
          review,
          outcome: { target, proposed, ifReactivated },
        } = structuredClone(await authorize());
        return {
          proposal: {
            kind: 'document-grant',
            action,
            doc: selected.doc,
            recipient: target,
            role: next,
            proposed,
            ifReactivated,
          },
          async authorize() {
            await authorize(review);
          },
          async commit() {
            selected.validate();
            const result = await session.request(signal =>
              access.applyGrant(review, signal)
            );
            if (result?.stale === true) throw stale();
            if (
              result?.stale !== false ||
              scoped(session, result).docId !== id ||
              result.targetUserId !== targetUserId ||
              result.previousRole !== target.direct ||
              result.role !== next
            )
              throw unavailable();
            return outcomes[action];
          },
        };
      });
    } finally {
      note?.dispose();
      session.dispose();
    }
  }

  return {
    async list(
      ws: WorkspaceInfo,
      id: string,
      options?: Options & { limit?: number; after?: string }
    ) {
      checkId(ws, id);
      const { after, limit = 25 } = options ?? {};
      if (
        (after !== undefined && !validId(after)) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        throw new PluginError(
          'invalid',
          'Expected a user ID and a limit between 1 and 50'
        );
      return readAccess(context, ws, read, options?.signal, session =>
        page(session, id, after, limit)
      );
    },
    onDidChange(ws: WorkspaceInfo, id: string, callback: () => void) {
      checkId(ws, id);
      return observeAccess(
        context,
        ws,
        read,
        'documentAccess.onDidChange',
        callback,
        (session, changed, end) => {
          // Never forward event payloads. Validate access on subscription and
          // after every invalidation. End on a denied or inconclusive check.
          let stopped = false;
          let checking = false;
          let again = false;
          const refresh = () => {
            if (stopped) return;
            if (checking) {
              again = true;
              return;
            }
            checking = true;
            page(session, id, undefined, 1).then(
              () => {
                checking = false;
                if (stopped) return;
                changed();
                if (again) {
                  again = false;
                  refresh();
                }
              },
              () => {
                if (!stopped) end();
              }
            );
          };
          const stop = session.core.access.watchDocumentAccess(
            id,
            refresh,
            end
          );
          // Deleting the note also removes its grants. Inventory updates
          // can reach the workspace without a separate grants event.
          const unwatch = binding.changes.subscribe(({ docId, kind }) => {
            if (docId === id && (kind === 'deleted' || kind === 'access'))
              end();
          });
          refresh();
          return () => {
            stopped = true;
            unwatch();
            stop();
          };
        }
      );
    },
    requestGrant: (
      ws: WorkspaceInfo,
      id: string,
      userId: string,
      role: GrantRole,
      options?: Options
    ) => request(ws, id, userId, 'grant', role, options),
    requestChangeRole: (
      ws: WorkspaceInfo,
      id: string,
      userId: string,
      role: GrantRole,
      options?: Options
    ) => request(ws, id, userId, 'change', role, options),
    requestRevoke: (
      ws: WorkspaceInfo,
      id: string,
      userId: string,
      options?: Options
    ) => request(ws, id, userId, 'revoke', null, options),
  };
}
