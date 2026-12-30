import type {
  InvitationAction,
  InvitationDays,
  InvitationReview,
  InvitationStatus,
} from '@affine/realtime';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { copyReviewedLink, reviewedClipboard } from './clipboard';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { PluginError } from './errors';
import { timestamp, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const outcomes = {
  generate: 'generated',
  renew: 'renewed',
  copy: 'copied',
  revoke: 'revoked',
} as const;
type Options = { signal?: AbortSignal };

function status(session: AccessSession, snapshot: InvitationStatus) {
  const { expiresAt } = scoped(session, snapshot);
  if (expiresAt === null) return { active: false } as const;
  if (!timestamp(expiresAt)) throw unavailable();
  return { active: true, expiresAt } as const;
}

function check(
  session: AccessSession,
  review: InvitationReview | null,
  action: InvitationAction,
  days: InvitationDays | null,
  previous?: InvitationReview
) {
  if (review === null) throw stale();
  const active = status(session, review);
  if (
    review.action !== action ||
    review.days !== days ||
    typeof review.connectionId !== 'string' ||
    !review.connectionId ||
    review.connectionId.length > 512 ||
    typeof review.revision !== 'string' ||
    !/^[a-zA-Z0-9_-]{0,64}$/.test(review.revision) ||
    typeof review.permissionGeneration !== 'string' ||
    !/^(0|[1-9]\d{0,18})$/.test(review.permissionGeneration) ||
    (review.workspaceName !== null &&
      (typeof review.workspaceName !== 'string' ||
        review.workspaceName.length > 65536)) ||
    !timestamp(review.reviewedAt)
  )
    throw unavailable();
  if (
    active.active === (action === 'generate') ||
    (active.active && active.expiresAt <= review.reviewedAt) ||
    (review.workspaceName !== null &&
      review.workspaceName !==
        (session.workspace.docCollection.meta?.name ?? '')) ||
    (previous &&
      (previous.connectionId !== review.connectionId ||
        previous.permissionGeneration !== review.permissionGeneration ||
        previous.revision !== review.revision ||
        previous.expiresAt !== review.expiresAt ||
        previous.workspaceName !== review.workspaceName))
  )
    throw stale();
  return review;
}

export function invitationLinksAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  async function request<A extends InvitationAction>(
    ws: WorkspaceInfo,
    action: A,
    days: InvitationDays | null,
    options?: Options
  ): Promise<(typeof outcomes)[A] | 'cancelled'> {
    if (
      (action === 'generate' || action === 'renew') &&
      days !== 1 &&
      days !== 3 &&
      days !== 7 &&
      days !== 30
    )
      throw new PluginError(
        'invalid',
        'Select a link lifetime of 1, 3, 7 or 30 days'
      );
    const session = openAccess(
      context,
      ws,
      ['invites.read', action === 'copy' ? 'invites.copy' : 'invites.manage'],
      options?.signal
    );
    const { access } = session.core;
    const clipboard = action === 'copy' ? reviewedClipboard() : undefined;
    try {
      return await confirmedChange(context, session, confirm, async () => {
        const origin = access.serverOrigin();
        if (!origin || !validId(session.workspace.id)) throw unavailable();
        function validate() {
          session.validate();
          if (access.serverOrigin() !== origin) throw stale();
        }
        const read = async (previous?: InvitationReview) => {
          validate();
          const response = await session.request(signal =>
            access.reviewInvitation(action, days, signal)
          );
          validate();
          return check(session, response?.review, action, days, previous);
        };
        const first = structuredClone(await read());
        return {
          proposal: {
            kind: 'invitation-link',
            action,
            days,
            origin,
            expiresAt: first.expiresAt,
          },
          accepted: clipboard?.accepted,
          async authorize() {
            await read(first);
          },
          async commit() {
            validate();
            const result = await session.request(signal =>
              access.applyInvitation(first, signal)
            );
            validate();
            if (result?.stale === true) throw stale();
            if (
              result?.stale !== false ||
              result.action !== action ||
              status(session, result).active === (action === 'revoke')
            )
              throw unavailable();
            if (clipboard) {
              if (result.expiresAt !== first.expiresAt) throw stale();
              const address = result.url;
              // Never copy an address for another server or expose it in the
              // return value, approval fields, diagnostics or error messages.
              if (
                typeof address !== 'string' ||
                !address.startsWith(origin + '/invite/') ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(
                  address.slice((origin + '/invite/').length)
                )
              )
                throw unavailable();
              await copyReviewedLink(clipboard, address);
            }
            return outcomes[action];
          },
        };
      });
    } finally {
      clipboard?.dispose();
      session.dispose();
    }
  }

  return {
    get: (ws: WorkspaceInfo, options?: Options) =>
      readAccess(
        context,
        ws,
        ['invites.read'],
        options?.signal,
        async session =>
          status(session, await session.request(session.core.access.invitation))
      ),
    requestGenerate: (
      ws: WorkspaceInfo,
      days: InvitationDays,
      options?: Options
    ) => request(ws, 'generate', days, options),
    requestRenew: (
      ws: WorkspaceInfo,
      days: InvitationDays,
      options?: Options
    ) => request(ws, 'renew', days, options),
    requestCopy: (ws: WorkspaceInfo, options?: Options) =>
      request(ws, 'copy', null, options),
    requestRevoke: (ws: WorkspaceInfo, options?: Options) =>
      request(ws, 'revoke', null, options),
  };
}
