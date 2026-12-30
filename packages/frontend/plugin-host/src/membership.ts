import type {
  MembershipChange,
  MembershipRequest,
  MembershipReview,
  PendingMembership,
} from '@affine/realtime';
import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { PluginError } from './errors';
import { person } from './people';
import { timestamp, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const read = ['members.read', 'membership.read'] as const;
const outcomes = {
  invite: 'invited',
  approve: 'approved',
  remove: 'removed',
  dismiss: 'dismissed',
  role: 'changed',
} as const;
const states = {
  pending: 'invited',
  waiting_review: 'needs-review',
  waiting_seat: 'waiting-for-seat',
} as const;
const email = z.string().email().max(254);
type Options = { signal?: AbortSignal };
type Role = 'collaborator' | 'admin';

function role(value: unknown): Role {
  if (value === 'admin') return value;
  if (value === 'member') return 'collaborator';
  throw unavailable();
}

function checkPerson(
  item: PendingMembership | NonNullable<MembershipReview['target']>
) {
  if (
    !validId(item?.userId) ||
    typeof item.name !== 'string' ||
    item.name.length > 65536
  )
    throw unavailable();
  role(item.role);
  if (item.state === 'active') {
    if (item.source !== null) throw unavailable();
    return;
  }
  if (
    typeof item.state !== 'string' ||
    !Object.hasOwn(states, item.state) ||
    (item.source !== 'email' && item.source !== 'link')
  )
    throw unavailable();
}

async function send(session: AccessSession, request: MembershipRequest) {
  if (!validId(session.workspace.id) || !session.account) throw unavailable();
  const id = session.account.id;
  const response = await session
    .request(signal => session.core.access.membership(request, id, signal))
    .catch(error => {
      // Older servers do not expose this route. Never retry by using a
      // mutation that cannot compare the reviewed membership.
      if (error instanceof PluginError && error.code === 'not_found')
        throw unavailable();
      throw error;
    });
  if (!response || typeof response !== 'object') throw unavailable();
  if ('error' in response) {
    switch (response.error) {
      case 'stale':
        throw stale();
      case 'permission_denied':
        throw denied();
      case 'limit':
        throw new PluginError('limit', 'No membership seat available');
      case 'invalid':
        throw new PluginError('invalid', 'Invalid membership request');
      default:
        throw unavailable();
    }
  }
  return response;
}

function sameChange(expected: MembershipChange, actual: MembershipChange) {
  if (expected.action === 'invite')
    return actual?.action === 'invite' && actual.email === expected.email;
  if (expected.action !== actual?.action || expected.userId !== actual.userId)
    return false;
  switch (expected.action) {
    case 'approve':
      return true;
    case 'remove':
      return actual.action === 'remove' && expected.pending === actual.pending;
    case 'role':
      return actual.action === 'role' && expected.role === actual.role;
  }
}

function checkReview(
  session: AccessSession,
  change: MembershipChange,
  review: MembershipReview,
  first?: MembershipReview
) {
  scoped(session, review);
  const { target, workspaceName, permissionGeneration, invitationGeneration } =
    review;
  if (
    !timestamp(review.reviewedAt) ||
    (change.action === 'invite'
      ? typeof invitationGeneration !== 'string' ||
        !/^(0|[1-9]\d{0,18})$/.test(invitationGeneration)
      : invitationGeneration !== null) ||
    typeof permissionGeneration !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/.test(permissionGeneration) ||
    (workspaceName !== null &&
      (typeof workspaceName !== 'string' || workspaceName.length > 65536))
  )
    throw unavailable();
  if (
    !sameChange(change, review.change) ||
    (workspaceName !== null &&
      workspaceName !== (session.workspace.docCollection.meta?.name ?? ''))
  )
    throw stale();
  if (change.action === 'invite') {
    if (target !== null) throw unavailable();
  } else {
    if (!target || target.userId !== change.userId) throw stale();
    checkPerson(target);
    if (
      typeof target.revision !== 'string' ||
      !/^\d{1,10}:\d{1,10}$/.test(target.revision) ||
      (target.email !== null &&
        (target.source !== 'email' || !email.safeParse(target.email).success))
    )
      throw unavailable();
    const active = target.state === 'active';
    if (
      (change.action === 'role' && (!active || target.role === change.role)) ||
      (change.action === 'approve' &&
        (target.state !== 'waiting_review' ||
          target.source !== 'link' ||
          target.role !== 'member')) ||
      (change.action === 'remove' && active === change.pending)
    )
      throw stale();
  }
  if (
    first &&
    (first.workspaceName !== workspaceName ||
      first.permissionGeneration !== permissionGeneration ||
      first.invitationGeneration !== invitationGeneration ||
      first.target?.revision !== target?.revision ||
      first.target?.role !== target?.role ||
      first.target?.source !== target?.source ||
      first.target?.state !== target?.state ||
      first.target?.name !== target?.name ||
      first.target?.email !== target?.email)
  )
    throw stale();
  return review;
}

export function membershipAPI(context: AccessContext, confirm?: ConfirmChange) {
  async function request<A extends keyof typeof outcomes>(
    ws: WorkspaceInfo,
    action: A,
    value: string,
    options?: Options,
    next?: Role
  ): Promise<(typeof outcomes)[A] | 'cancelled'> {
    let change: MembershipChange;
    if (action === 'invite') {
      const address =
        typeof value === 'string' ? value.trim().toLowerCase() : '';
      if (!email.safeParse(address).success)
        throw new PluginError('invalid', 'Expected one email address');
      change = { action: 'invite', email: address };
    } else {
      if (!validId(value))
        throw new PluginError('invalid', 'Expected a member ID');
      if (action === 'role') {
        if (next !== 'collaborator' && next !== 'admin')
          throw new PluginError(
            'invalid',
            'Expected a collaborator or admin role'
          );
        change = {
          action: 'role',
          userId: value,
          role: next === 'admin' ? 'admin' : 'member',
        };
      } else if (action === 'approve')
        change = { action: 'approve', userId: value };
      else
        change = {
          action: 'remove',
          userId: value,
          pending: action === 'dismiss',
        };
    }
    const connection = new AbortController();
    const session = openAccess(
      context,
      ws,
      [
        ...read,
        action === 'invite' ? 'membership.invite' : 'membership.manage',
      ],
      options?.signal
        ? AbortSignal.any([options.signal, connection.signal])
        : connection.signal
    );
    try {
      globalThis.addEventListener?.(
        'offline',
        () => {
          connection.abort(
            new PluginError('offline', 'Reconnect to review membership')
          );
        },
        { once: true, signal: session.signal }
      );
      if (change.action !== 'invite' && session.account?.id === change.userId)
        throw denied();
      return await confirmedChange(context, session, confirm, async () => {
        const { access } = session.core;
        const origin = access.serverOrigin();
        if (!origin) throw unavailable();
        function validate() {
          session.validate();
          if (access.serverOrigin() !== origin) throw stale();
        }
        const review = async (previous?: MembershipReview) => {
          validate();
          const response = await send(session, { op: 'review', change });
          validate();
          if (!('review' in response)) throw unavailable();
          return checkReview(session, change, response.review, previous);
        };
        const first = structuredClone(await review());
        const { target } = first;
        return {
          proposal: {
            kind: 'membership',
            action,
            origin,
            recipient: target && { id: target.userId, name: target.name },
            email:
              change.action === 'invite'
                ? change.email
                : (target?.email ?? null),
            state: target?.state ?? null,
            current: target && role(target.role),
            proposed:
              change.action === 'role'
                ? role(change.role)
                : action === 'invite' || action === 'approve'
                  ? 'collaborator'
                  : null,
          },
          async authorize() {
            await review(first);
          },
          async commit() {
            validate();
            const result = await send(session, { op: 'apply', review: first });
            validate();
            if (
              !('applied' in result) ||
              scoped(session, result).applied !== change.action
            )
              throw unavailable();
            return outcomes[action];
          },
        };
      });
    } finally {
      connection.abort();
      session.dispose();
    }
  }

  return {
    async listPending(
      ws: WorkspaceInfo,
      {
        after,
        limit = 25,
        signal,
      }: Options & {
        after?: string;
        limit?: number;
      } = {}
    ) {
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50 ||
        (after !== undefined && !validId(after))
      )
        throw new PluginError(
          'invalid',
          'Expected a cursor and a page size from 1 to 50'
        );
      return readAccess(context, ws, read, signal, async session => {
        const response = await send(session, { op: 'list', after, limit });
        if (!('items' in response)) throw unavailable();
        const { items, more } = scoped(session, response);
        if (
          !Array.isArray(items) ||
          items.length > limit ||
          typeof more !== 'boolean' ||
          (more && items.length !== limit)
        )
          throw unavailable();
        const seen = new Set([after]);
        const entries = items.map(item => {
          checkPerson(item);
          if (
            !timestamp(item.createdAt) ||
            seen.has(item.userId) ||
            !Object.hasOwn(states, item.state)
          )
            throw unavailable();
          seen.add(item.userId);
          return {
            ...person({ id: item.userId, name: item.name }),
            status: states[item.state],
            source: item.source,
            role: role(item.role),
            createdAt: item.createdAt,
          };
        });
        return {
          items: entries,
          ...(more && { next: entries[entries.length - 1].id }),
        };
      });
    },
    requestInvite: (ws: WorkspaceInfo, address: string, options?: Options) =>
      request(ws, 'invite', address, options),
    requestApprove: (ws: WorkspaceInfo, userId: string, options?: Options) =>
      request(ws, 'approve', userId, options),
    requestDismiss: (ws: WorkspaceInfo, userId: string, options?: Options) =>
      request(ws, 'dismiss', userId, options),
    requestRemove: (ws: WorkspaceInfo, userId: string, options?: Options) =>
      request(ws, 'remove', userId, options),
    requestChangeRole: (
      ws: WorkspaceInfo,
      userId: string,
      role: Role,
      options?: Options
    ) => request(ws, 'role', userId, options, role),
  };
}
