import type { RetentionReview } from '@affine/realtime/record-quota';
import {
  choiceInput,
  membersInput,
  type ScopePreview,
  type ScopeUpdate,
  scopeUpdate,
} from '@affine/realtime/record-scope-policy';
import {
  customFields,
  type Enrollment,
  extendsRegistration,
  isCustomField,
  policyReply,
  type PolicyRequest,
  policyRequest,
  recordId,
  type RecordIdentity,
  recordIdentity,
  recordKey,
  type RecordPolicy,
  recordPolicy,
  type RecordReview,
  type RecordType,
  recordType,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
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
  .object({
    expected: recordId.nullable(),
    policy: recordPolicy,
    customFields: z
      .array(customFields)
      .min(1)
      .max(32)
      .refine(
        items => new Set(items.map(item => item.type)).size === items.length
      )
      .optional(),
  })
  .strict();
// SDK callers may keep an immutable policy. Parsing makes the approved copy.
type Input<T> = { readonly [K in keyof T]: Input<T[K]> };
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

  // A projection belongs to one continuous read grant and workspace account.
  // Never update synchronous configure() registrations or cache SDK-owned values.
  const resolved = new Map<string, RecordType>();
  let generation = 0;
  let owner = '';
  const sessionScope = revisionScope(access, 'records.read', () => {
    resolved.clear();
    generation++;
  });
  const base = (type: string) => {
    const registered = data.contributions?.recordTypes.get(type);
    if (!registered?.customizable)
      throw new PluginError(
        'invalid',
        'Register a customizable record type first'
      );
    return registered;
  };
  const remember = (session: AccessSession, definitions: RecordType[]) => {
    sessionScope(session);
    owner = access.host.dataAccount;
    for (const spec of definitions) {
      if (!spec.customizable) continue;
      if (!extendsRegistration(base(spec.type), spec))
        throw new PluginError(
          'version',
          'The workspace schema needs a different registration'
        );
    }
    for (const spec of definitions)
      if (spec.customizable) {
        resolved.set(spec.type, structuredClone(spec));
      }
  };

  async function proposedTypes(
    session: AccessSession,
    input: z.infer<typeof proposal>
  ) {
    const types = new Map(data.contributions?.recordTypes);
    const changes = input.customFields ?? [];
    if (!types.size && !changes.length) return [];
    for (const change of changes) base(change.type);
    if (![...types.values()].some(t => t.customizable))
      return [...types.values()];
    // An ordinary role edit must preserve the workspace's current fields even
    // when an administrator has just reloaded and has not read them yet.
    if (input.expected !== null) {
      const current = await inspect(session);
      if (current?.policyVersion !== input.expected) throw stale();
      for (const definition of current.definitions) {
        const original = types.get(definition.type);
        if (
          !original?.customizable ||
          !definition.customizable ||
          changes.some(c => c.type === definition.type)
        )
          continue;
        if (extendsRegistration(original, definition)) {
          types.set(definition.type, definition);
        } else if (
          input.policy.enabled &&
          definition.fields.some(f => f.custom)
        ) {
          throw new PluginError(
            'version',
            'Include the workspace fields in the updated registration'
          );
        }
      }
    }
    for (const change of changes) {
      const original = base(change.type);
      const spec = parse(recordType, {
        ...original,
        version: change.version,
        fields: [...original.fields, ...change.fields],
      });
      if (!extendsRegistration(original, spec))
        throw new PluginError(
          'version',
          'Choose a new version for custom fields'
        );
      types.set(change.type, spec);
    }
    return [...types.values()];
  }

  return {
    definition(spec: RecordType) {
      return (
        (spec.customizable && owner === access.host.dataAccount
          ? resolved.get(spec.type)
          : undefined) ?? spec
      );
    },
    api: {
      async loadFields(
        ws: WorkspaceInfo,
        type: string,
        input: z.input<typeof options> = {}
      ) {
        const schema = base(parse(recordKey, type));
        const { signal } = parse(options, input);
        const session = openAccess(access, ws, ['records.read'], signal);
        try {
          const started = generation;
          const reply = await send(session, { action: 'fields', schema });
          if (started !== generation) throw stale();
          if (reply.status !== 'fields' || reply.definition.type !== type)
            throw unavailable();
          const definition = reply.definition;
          remember(session, [definition]);
          return {
            type,
            version: definition.version,
            fields: definition.fields.filter(isCustomField),
          };
        } finally {
          session.dispose();
        }
      },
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
        change: Input<z.input<typeof proposal>>,
        input?: z.input<typeof options>
      ) {
        const parsed = parse(proposal, change);
        const session = parsed.customFields
          ? openAccess(
              access,
              ws,
              ['records.read', 'records.authorize', 'records.manage'],
              parse(options, input ?? {}).signal
            )
          : manage(ws, input);
        try {
          const principal = identity(access, session);
          const { task } = parse(policyRequest, {
            ...principal,
            task: {
              action: 'authorize',
              expected: parsed.expected,
              policy: parsed.policy,
              definitions: await proposedTypes(session, parsed),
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
              if (definitions.some(spec => spec.customizable)) {
                if (
                  JSON.stringify(result.current.definitions) !==
                  JSON.stringify(definitions)
                )
                  throw unavailable();
                generation++;
                remember(session, result.current.definitions);
              }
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
