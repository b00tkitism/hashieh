import {
  removalApply,
  removalReply,
  removalRequest,
} from '@affine/realtime/record-remove';
import {
  type RecordData,
  recordId,
  recordKey,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import { localRemoval } from './structured-records-local';
import type { WorkspaceInfo } from './workspace';

const ref = z.object({
  type: recordKey,
  id: recordId,
  version: z.string().min(1).max(2048),
});
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();

export function recordRemoval(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Connected = Awaited<ReturnType<typeof enrollment.connect>>;
  return async function remove(
    ws: WorkspaceInfo,
    input: unknown,
    opts: z.input<typeof options> = {}
  ) {
    const { id, type, version } = parse(ref, input);
    const spec = definition(type);
    const { signal } = parse(options, opts);
    signal?.throwIfAborted();
    const files = spec.fields.some(field => field.kind === 'attachment');
    const active = openReviewScope(
      access,
      ws,
      () => {},
      [
        'records.read',
        'records.write',
        'records.delete',
        ...(files ? ['records.files.write' as const] : []),
      ],
      true
    );
    const { session } = active;
    const detach = active.cancelWith(signal);
    const fields = { type, version: spec.version };
    function verify(connected: Connected, raw: unknown) {
      active.check();
      const reply = removalReply.safeParse(raw);
      if (!reply.success) throw unavailable();
      enrollment.verify(session, connected, reply.data);
      const { authority, result } = reply.data;
      if (
        reply.data.type !== type ||
        reply.data.version !== spec.version ||
        connected.authority.leaseId !== authority.leaseId ||
        connected.authority.policyVersion !== authority.policyVersion ||
        connected.authority.enrollmentId !== authority.enrollmentId
      )
        throw denied();
      if (result.status === 'error')
        throw new PluginError(result.code, 'Record could not be removed');
      return result;
    }
    try {
      await active.watch();
      const local = session.core.local;
      const initial = local
        ? undefined
        : await enrollment.connect(session, spec);
      const base =
        scope(session) + (initial ? initial.authority.policyVersion + '.' : '');
      const expected = version.slice(base.length);
      if (!version.startsWith(base) || !recordId.safeParse(expected).success)
        throw stale();
      return await confirmedChange(access, session, confirm, async () => {
        let before: RecordData;
        let next: Connected | undefined;
        let review: z.infer<typeof removalApply>['review'] | undefined;
        if (initial) {
          const plan = parse(removalRequest, {
            ...initial,
            ...fields,
            task: { action: 'remove-plan', id, expected },
          });
          const start = performance.now(),
            wall = Date.now();
          const result = verify(
            initial,
            await session.request(pending =>
              session.core.access.recordRemoval(plan, pending)
            )
          );
          if (result.status !== 'review') throw unavailable();
          active.validFor(
            result.validFor -
              Math.max(Date.now() - wall, performance.now() - start)
          );
          before = result.before;
          review = result.review;
        } else {
          before = await localRemoval(data, session, spec, id, expected, false);
        }
        active.check();
        if (
          before.id !== id ||
          before.type !== type ||
          before.schemaVersion !== spec.version ||
          before.version !== expected ||
          validateRecord(spec, before.values).issues.length
        )
          throw unavailable();
        return {
          proposal: {
            kind: 'record-remove',
            type,
            id,
            revision: expected,
            values: before.values,
            local,
          },
          authorize: async () => {
            if (initial) {
              next = await enrollment.connect(session, spec);
              if (
                initial.authority.enrollmentId !==
                  next.authority.enrollmentId ||
                initial.authority.policyVersion !== next.authority.policyVersion
              )
                throw stale();
            }
            active.check();
          },
          commit: async () => {
            active.check();
            signal?.throwIfAborted();
            if (!initial) {
              await localRemoval(data, session, spec, id, expected, true);
            } else {
              if (!next || !review) throw stale();
              const request = parse(removalApply, {
                ...next,
                ...fields,
                task: { action: 'remove', id, expected },
                review,
              });
              const raw = await session.request(pending => {
                active.check();
                detach();
                return session.core.access.applyRecordRemoval(request, pending);
              });
              const result = verify(next, raw);
              if (result.status !== 'removed' || result.id !== id)
                throw unavailable();
            }
            return 'removed' as const;
          },
        };
      });
    } finally {
      detach();
      active.close();
    }
  };
}
