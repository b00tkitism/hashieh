import {
  extensionDecision,
  extensionPolicy,
  type ExtensionSnapshot,
} from '@affine/realtime/extension-policy';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';

const stored = z
  .object({
    revision: z.string().uuid(),
    policy: extensionPolicy,
  })
  .strict();

/** Call under the same workspace and generation lock as the operation.
 * Absence of a policy has a defined default. An invalid policy never does. */
export async function storedWorkspacePolicy(
  tx: Prisma.TransactionClient,
  workspaceId: string
): Promise<Omit<ExtensionSnapshot, 'canManage'> | null> {
  const [row] = await tx.$queryRaw<unknown[]>`
    SELECT revision, policy FROM workspace_extension_policies
    WHERE workspace_id=${workspaceId} FOR SHARE`;
  if (row === undefined)
    return { revision: null, policy: { otherwise: 'allow', rules: [] } };
  const result = stored.safeParse(row);
  return result.success ? result.data : null;
}

export async function permitsWorkspaceExtension(
  tx: Prisma.TransactionClient,
  identity: { workspaceId: string; extensionId: string; packageVersion: string }
) {
  const current = await storedWorkspacePolicy(tx, identity.workspaceId);
  return (
    current !== null &&
    extensionDecision(
      current.policy,
      identity.extensionId,
      identity.packageVersion
    ) !== 'restrict'
  );
}
