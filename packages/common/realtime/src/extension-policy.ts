import { z } from 'zod';

const entity = z.string().min(1).max(512);
const revision = z.string().uuid().nullable();

const identifier = z
  .string()
  .max(160)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/)
  .refine(id => id !== 'index.json' && id !== 'revision.json');

// A policy names one release or every release. No implicit range or glob.
// Use the same exact build metadata on both sides, ignoring an optional v.
const exact = z
  .string()
  .min(1)
  .max(256)
  .refine(raw => {
    const match =
      /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(
        raw
      );
    if (!match) return false;
    const leading = (value: string) => /^0\d+$/.test(value);
    return (
      match
        .slice(1, 4)
        .every(n => !leading(n) && Number.isSafeInteger(Number(n))) &&
      (!match[4] || match[4].split('.').every(n => n && !leading(n))) &&
      (!match[5] || match[5].split('.').every(Boolean))
    );
  });
export const extensionRule = z
  .object({
    id: identifier,
    decision: z.enum(['allow', 'restrict', 'recommend']),
    version: exact.optional(),
  })
  .strict();
export type ExtensionRule = z.infer<typeof extensionRule>;

export const extensionPolicy = z
  .object({
    otherwise: z.enum(['allow', 'restrict']),
    rules: z
      .array(extensionRule)
      .max(128)
      .refine(rows =>
        rows.every(({ id }, index) => !index || rows[index - 1].id < id)
      ),
  })
  .strict();
export type ExtensionPolicy = z.infer<typeof extensionPolicy>;

export function extensionDecision(
  policy: ExtensionPolicy,
  id: string,
  version: string
): ExtensionRule['decision'] {
  const rule = policy.rules.find(row => row.id === id);
  if (!rule) return policy.otherwise;
  if (
    !rule.version ||
    rule.version.replace(/^v/, '') === version.trim().replace(/^v/, '')
  )
    return rule.decision;
  // A positive exact pin excludes all other versions. A restriction excludes
  // only its own version and defers every other version to the default.
  return rule.decision === 'restrict' ? policy.otherwise : 'restrict';
}

export const policyTarget = z
  .object({
    accountId: entity,
    workspaceId: entity,
  })
  .strict();
export const policyEdit = policyTarget.extend({
  expected: revision,
  policy: extensionPolicy,
});
const review = z
  .object({ reviewId: z.string().uuid(), connectionId: entity })
  .strict();
export const policyCommit = policyEdit.extend({ review });
export const extensionSnapshot = z
  .object({
    revision,
    policy: extensionPolicy,
    canManage: z.boolean(),
  })
  .strict();
export const workspacePolicyReply = policyTarget.extend({
  result: z.discriminatedUnion('status', [
    extensionSnapshot.extend({ status: z.literal('current') }),
    extensionSnapshot.extend({
      status: z.literal('review'),
      review,
      expiresAt: z.number().int().positive(),
      proposed: extensionPolicy,
    }),
    extensionSnapshot.extend({ status: z.literal('applied') }),
    z
      .object({
        status: z.enum(['stale', 'limit', 'denied', 'unavailable']),
      })
      .strict(),
  ]),
});
export type PolicyTarget = z.infer<typeof policyTarget>;
export type PolicyEdit = z.infer<typeof policyEdit>;
export type PolicyCommit = z.infer<typeof policyCommit>;
export type ExtensionSnapshot = z.infer<typeof extensionSnapshot>;
export type WorkspacePolicyReply = z.infer<typeof workspacePolicyReply>;
