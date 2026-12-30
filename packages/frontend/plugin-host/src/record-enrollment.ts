import type { RetentionReview } from '@affine/realtime/record-quota';
import {
  choiceInput,
  membersInput,
  type ScopePreview,
  type ScopeUpdate,
  scopeUpdate,
} from '@affine/realtime/record-scope-policy';
import {
  type Enrollment,
  policyReply,
  type PolicyRequest,
  policyRequest,
  recordId,
  type RecordIdentity,
  recordIdentity,
  type RecordPolicy,
  recordPolicy,
  type RecordReview,
  type RecordType,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const proposal = z
  .object({ expected: recordId.nullable(), policy: recordPolicy })
  .strict();
export type RecordPolicyProposal =
  | {
      kind: 'record-access';
      scopeUpdate: ScopeUpdate;
      preview: ScopePreview;
      packageVersion: string;
      packageDigest: string;
    }
  | {
      kind: 'record-access';
      previous: Enrollment | null;
      retention?: RetentionReview;
      proposed: {
        packageVersion: string;
        packageDigest: string;
        policy: RecordPolicy;
        definitions: RecordType[];
      };
    };

export function identity(
  access: AccessContext,
  session: AccessSession
): RecordIdentity {
  session.validate();
  const { entry, host } = access;
  const { manifest, source } = entry;
  source.checkApproval?.();
  if (
    host.entries.get(manifest.id) !== entry ||
    source.development ||
    source.revoked ||
    !source.installed ||
    !source.enabled ||
    source.savedApproval !== source.approval ||
    !source.hashes?.has(source.approval) ||
    !session.account?.id ||
    session.core.local
  )
    throw denied();
  return parse(recordIdentity, {
    workspaceId: session.workspace.id,
    accountId: session.account.id,
    extensionId: manifest.id,
    protocol: 1,
    packageVersion: manifest.version,
    packageDigest: source.approval,
  });
}

function matches(a: RecordIdentity, b: RecordIdentity) {
  return (
    a.workspaceId === b.workspaceId &&
    a.accountId === b.accountId &&
    a.extensionId === b.extensionId &&
    a.packageVersion === b.packageVersion &&
    a.packageDigest === b.packageDigest &&
    a.protocol === b.protocol
  );
}

export function recordEnrollment(
  data: DataContext,
  access: AccessContext,
  confirm?: ConfirmChange
) {
  async function send(
    session: AccessSession,
    task: PolicyRequest['task'],
    review?: RecordReview
  ) {
    const principal = identity(access, session);
    const input = parse(policyRequest, { ...principal, task });
    const reply = await session.request(signal =>
      review
        ? session.core.access.applyRecordPolicy(
            { request: input, review },
            signal
          )
        : session.core.access.recordPolicy(input, signal)
    );
    if (!matches(identity(access, session), principal)) throw denied();
    const response = policyReply.safeParse(reply);
    if (!response.success) throw unavailable();
    if (!matches(response.data, principal)) throw denied();
    const { result } = response.data;
    if (result.status === 'error')
      throw new PluginError(result.code, 'Record access could not be verified');
    return result;
  }

  async function inspect(session: AccessSession) {
    const reply = await send(session, { action: 'inspect' });
    if (reply.status !== 'policy') throw unavailable();
    return reply.current;
  }

  function manage(ws: WorkspaceInfo, input: z.input<typeof options> = {}) {
    const { signal } = parse(options, input);
    return openAccess(
      access,
      ws,
      ['records.read', 'records.authorize'],
      signal
    );
  }

  async function members(
    session: AccessSession,
    request: z.input<typeof membersInput>
  ) {
    const reply = await send(session, { action: 'scope-members', ...request });
    if (reply.status !== 'scope-members') throw unavailable();
    const { page } = reply;
    if (
      page.scope !== request.scope ||
      (request.after && request.after.policyVersion !== page.policyVersion)
    )
      throw stale();
    if (
      page.items.length > (request.first ?? 50) ||
      (page.next &&
        (!page.items.length ||
          page.next.scope !== request.scope ||
          page.next.policyVersion !== page.policyVersion ||
          page.next.offset !==
            (request.after?.offset ?? 0) + page.items.length))
    )
      throw unavailable();
    return page;
  }

  return {
    api: {
      async scopeMembers(
        ws: WorkspaceInfo,
        request: z.input<typeof membersInput>,
        input?: z.input<typeof options>
      ) {
        const parsed = parse(membersInput, request);
        const session = manage(ws, input);
        try {
          return await members(session, parsed);
        } finally {
          session.dispose();
        }
      },
      async choiceValues(
        ws: WorkspaceInfo,
        request: z.input<typeof choiceInput>,
        input: z.input<typeof options> = {}
      ) {
        const parsed = parse(choiceInput, request);
        const { signal } = parse(options, input);
        const session = openAccess(access, ws, ['records.read'], signal);
        try {
          const field = data.contributions?.recordTypes
            .get(parsed.type)
            ?.fields.find(f => f.key === parsed.field);
          if (!field?.runtimeChoices)
            throw new PluginError(
              'invalid',
              'Field does not support runtime choices'
            );
          const reply = await send(session, {
            action: 'choice-values',
            ...parsed,
          });
          if (reply.status !== 'choice-values') throw unavailable();
          const { page } = reply;
          if (
            page.scope !== parsed.scope ||
            page.type !== parsed.type ||
            page.field !== parsed.field ||
            !field.options?.every(id => page.options.some(o => o.id === id))
          )
            throw unavailable();
          return page;
        } finally {
          session.dispose();
        }
      },
      async updateScope(
        ws: WorkspaceInfo,
        update: z.input<typeof scopeUpdate>,
        input?: z.input<typeof options>
      ) {
        const parsed = parse(scopeUpdate, update);
        const task = { action: 'scope-update', ...parsed } as const;
        const session = manage(ws, input);
        try {
          const principal = identity(access, session);
          const preliminary = await send(session, task);
          if (preliminary.status !== 'scope-review') throw unavailable();
          const { preview, review } = preliminary;
          if (
            preview.scope !== parsed.scope ||
            preview.policyVersion !== parsed.expected
          )
            throw stale();
          return await confirmedChange(access, session, confirm, async () => ({
            proposal: {
              kind: 'record-access',
              scopeUpdate: parsed,
              preview,
              packageVersion: principal.packageVersion,
              packageDigest: principal.packageDigest,
            },
            authorize: async () => {
              const page = await members(session, {
                scope: parsed.scope,
                first: 1,
              });
              if (
                !matches(principal, identity(access, session)) ||
                page.policyVersion !== parsed.expected
              )
                throw stale();
            },
            commit: async () => {
              const result = await send(session, task, review);
              if (
                result.status !== 'scope-saved' ||
                result.receipt.scope !== parsed.scope ||
                result.receipt.policyVersion === parsed.expected
              )
                throw unavailable();
              return result.receipt;
            },
          }));
        } finally {
          session.dispose();
        }
      },
      async policy(ws: WorkspaceInfo, input?: z.input<typeof options>) {
        const session = manage(ws, input);
        try {
          return await inspect(session);
        } finally {
          session.dispose();
        }
      },
      async policyRevision(
        ws: WorkspaceInfo,
        revision: string,
        input?: z.input<typeof options>
      ) {
        const id = parse(recordId, revision);
        const session = manage(ws, input);
        try {
          const reply = await send(session, {
            action: 'policy-revision',
            revision: id,
          });
          if (
            reply.status !== 'revision' ||
            (reply.current && reply.current.policyVersion !== id)
          )
            throw unavailable();
          return reply.current
            ? { current: reply.current, previous: reply.previous }
            : null;
        } finally {
          session.dispose();
        }
      },
      async authorize(
        ws: WorkspaceInfo,
        change: z.input<typeof proposal>,
        input?: z.input<typeof options>
      ) {
        const parsed = parse(proposal, change);
        const session = manage(ws, input);
        try {
          const principal = identity(access, session);
          const { task } = parse(policyRequest, {
            ...principal,
            task: {
              action: 'authorize',
              ...parsed,
              definitions: [
                ...(data.contributions?.recordTypes.values() ?? []),
              ],
            },
          });
          if (task.action !== 'authorize') throw unavailable();
          const { policy, definitions } = task;
          const preliminary = await send(session, task);
          if (preliminary.status !== 'review') throw unavailable();
          const { current: previous, review } = preliminary;
          const check = (now: Enrollment | null) => {
            if (
              !matches(principal, identity(access, session)) ||
              (now?.policyVersion ?? null) !== task.expected
            )
              throw stale();
          };
          check(previous);
          return await confirmedChange(access, session, confirm, async () => ({
            proposal: {
              kind: 'record-access',
              previous,
              ...(preliminary.retention
                ? { retention: preliminary.retention }
                : {}),
              proposed: {
                packageVersion: principal.packageVersion,
                packageDigest: principal.packageDigest,
                policy,
                definitions,
              },
            },
            authorize: async () => check(await inspect(session)),
            commit: async () => {
              const result = await send(session, task, review);
              if (result.status !== 'policy' || !result.current)
                throw unavailable();
              return result.current;
            },
          }));
        } finally {
          session.dispose();
        }
      },
    },
    async connect(session: AccessSession, schema: RecordType) {
      const principal = identity(access, session);
      const result = await send(session, { action: 'connect', schema });
      if (result.status !== 'connected') throw unavailable();
      return { ...principal, authority: result.authority };
    },
    verify(
      session: AccessSession,
      request: RecordIdentity,
      reply: RecordIdentity
    ) {
      if (
        !matches(request, reply) ||
        !matches(identity(access, session), request)
      )
        throw denied();
    },
  };
}
