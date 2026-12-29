import {
  fitsSubmission,
  generatedSubmissionFields,
  submissionApply,
  type SubmissionChange,
  submissionDraft,
  type SubmissionEndpoint,
  submissionReply,
  submissionRequest,
} from '@affine/realtime/record-submissions';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import type { RecordSubmissionProposal } from './record-submission-review';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.input<typeof options>;
const selected = z.object({
  type: recordKey,
  endpoint: recordId,
  version: z.string().min(1).max(2048),
});
type Selected = z.infer<typeof selected>;
type Intent =
  | Extract<SubmissionChange, { action: 'enable' }>
  | { action: 'revoke'; selected: Selected };
const invalid = () =>
  new PluginError(
    'invalid',
    'Select writable submission fields, an explicit audience, a limit and an expiry within 30 days'
  );

export function recordSubmissions(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  async function operate(
    ws: WorkspaceInfo,
    type: string,
    opts: Options,
    intent?: Intent
  ) {
    const spec = definition(type);
    if (intent?.action === 'enable' && !fitsSubmission(spec, intent.draft))
      throw invalid();
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const active = openReviewScope(
      access,
      { id: ws.id },
      () => {},
      [
        'records.read',
        'records.write',
        'records.manage',
        'records.submissions',
      ],
      !!intent
    );
    const { session } = active;
    const forget = active.cancelWith(signal);
    try {
      if (session.core.local) throw unavailable();
      const origin = session.core.access.serverOrigin();
      if (!origin) throw unavailable();
      const check = () => {
        active.check();
        if (session.core.access.serverOrigin() !== origin) throw stale();
      };
      await active.watch();
      const connected = await enrollment.connect(session, spec);
      const prefix = scope(session) + connected.authority.policyVersion + '.';
      const target = (current: Connected) => ({
        ...current,
        type,
        version: spec.version,
      });
      const verify = (raw: unknown, current: Connected) => {
        check();
        const reply = submissionReply.safeParse(raw);
        if (!reply.success) throw unavailable();
        enrollment.verify(session, target(current), reply.data);
        const { authority, result } = reply.data;
        if (
          reply.data.type !== type ||
          reply.data.version !== spec.version ||
          authority.leaseId !== current.authority.leaseId ||
          authority.policyVersion !== connected.authority.policyVersion ||
          authority.enrollmentId !== connected.authority.enrollmentId
        )
          throw denied();
        if (result.status === 'error')
          throw new PluginError(result.code, 'Submission endpoint unavailable');
        return result;
      };
      const present = (item: SubmissionEndpoint) => {
        if (item.type !== type) throw unavailable();
        return { ...item, version: prefix + item.version };
      };
      let change: SubmissionChange | undefined;
      if (intent?.action === 'revoke') {
        const { endpoint, version } = intent.selected;
        const revision = version.slice(prefix.length);
        if (
          !version.startsWith(prefix) ||
          !recordId.safeParse(revision).success
        )
          throw stale();
        change = { action: 'revoke', endpoint, version: revision };
      } else if (intent) change = intent;
      const message = parse(submissionRequest, {
        ...target(connected),
        task: change
          ? { action: 'submission-plan', change }
          : { action: 'submission-list' },
      });
      const start = performance.now(),
        wall = Date.now();
      const initial = verify(
        await session.request(pending => {
          check();
          return session.core.access.recordSubmissions(message, pending);
        }),
        connected
      );
      if (!change) {
        if (
          initial.status !== 'list' ||
          new Set(initial.items.map(item => item.endpoint)).size !==
            initial.items.length
        )
          throw unavailable();
        return initial.items.map(present);
      }
      const requested = change;
      if (initial.status !== 'review') throw unavailable();
      active.validFor(
        initial.validFor -
          Math.max(performance.now() - start, Date.now() - wall)
      );
      const base = {
        kind: 'record-submission' as const,
        owner: connected.accountId,
        origin,
      };
      let proposal: RecordSubmissionProposal;
      if (requested.action === 'enable') {
        if (initial.before || !fitsSubmission(spec, requested.draft))
          throw stale();
        proposal = {
          ...base,
          action: 'enable',
          draft: structuredClone(requested.draft),
          generated: generatedSubmissionFields(spec),
        };
      } else {
        const before = initial.before;
        if (
          !before ||
          before.type !== type ||
          before.endpoint !== requested.endpoint ||
          before.version !== requested.version
        )
          throw stale();
        proposal = { ...base, action: 'revoke', before };
      }
      let approved: Connected | undefined;
      return await confirmedChange(access, session, confirm, async () => ({
        proposal,
        authorize: async () => {
          check();
          approved = await enrollment.connect(session, spec);
          check();
          if (
            approved.authority.enrollmentId !==
              connected.authority.enrollmentId ||
            approved.authority.policyVersion !==
              connected.authority.policyVersion
          )
            throw stale();
        },
        commit: async () => {
          const current = approved;
          if (!current) throw stale();
          const apply = parse(submissionApply, {
            ...target(current),
            task: { action: 'submission-apply', change: requested },
            review: initial.review,
          });
          const receipt = verify(
            await session.request(pending => {
              check();
              if (
                requested.action === 'enable' &&
                !fitsSubmission(spec, requested.draft)
              )
                throw stale();
              signal?.throwIfAborted();
              forget();
              return session.core.access.applyRecordSubmissions(apply, pending);
            }),
            current
          );
          if (requested.action === 'revoke') {
            if (
              receipt.status !== 'revoked' ||
              receipt.endpoint !== requested.endpoint
            )
              throw unavailable();
            return 'revoked' as const;
          }
          const { draft } = requested;
          if (
            receipt.status !== 'enabled' ||
            receipt.item.limit !== draft.limit ||
            receipt.item.audience !== draft.audience ||
            receipt.item.expiresAt !== draft.expiresAt ||
            receipt.item.accepted !== 0 ||
            !receipt.item.active ||
            JSON.stringify(receipt.item.fields) !== JSON.stringify(draft.fields)
          )
            throw unavailable();
          return present(receipt.item);
        },
      }));
    } finally {
      forget();
      active.close();
    }
  }
  return {
    async list(ws: WorkspaceInfo, type: string, opts: Options = {}) {
      const value = await operate(ws, parse(recordKey, type), opts);
      if (!Array.isArray(value)) throw unavailable();
      return value;
    },
    async enable(ws: WorkspaceInfo, raw: unknown, opts: Options = {}) {
      const draft = parse(submissionDraft, raw);
      const value = await operate(ws, draft.type, opts, {
        action: 'enable',
        draft,
      });
      if (Array.isArray(value) || value === 'revoked') throw unavailable();
      return value;
    },
    async revoke(ws: WorkspaceInfo, raw: unknown, opts: Options = {}) {
      const item = parse(selected, raw);
      const value = await operate(ws, item.type, opts, {
        action: 'revoke',
        selected: item,
      });
      if (value !== 'cancelled' && value !== 'revoked') throw unavailable();
      return value;
    },
  };
}
