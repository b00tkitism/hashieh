import type { Logger } from '@nestjs/common';

import { ActionForbidden } from '../../base';
import type { BackendRuntimeProvider } from '../backend-runtime';
import { containsUrlOrDomain } from '../content-policy';

export function checkInvitationName(name: string) {
  if (containsUrlOrDomain(name)) {
    throw new ActionForbidden(
      'Workspace names containing links or domains cannot be used to invite members.'
    );
  }
  return name;
}

export async function assertInvitationLinkAllowed(
  runtime: BackendRuntimeProvider,
  logger: Logger,
  input: { actorUserId: string; workspaceId: string }
) {
  const decision = await runtime.evaluateWorkspaceInviteLinkV1(
    input.actorUserId,
    input.workspaceId
  );
  if (decision.allowed) return;

  logger.warn('Workspace action rejected', {
    ...input,
    reason: decision.reason,
    retryAfter: decision.retryAfterSeconds,
  });
  throw new ActionForbidden('This feature is temporarily unavailable for you.');
}
