import {
  isLargeMigration,
  migrationApply,
  migrationBatchSize,
  migrationRename,
  migrationReply,
  migrationRequest,
  migrationReviewMs,
  type MigrationSpec,
  migrationSpec,
  migrationStepMs,
} from '@affine/realtime/record-migration';
import {
  type RecordReview,
  recordScope,
  type RecordType,
} from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied, unavailable } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { invoke } from './lifetime';
import { type BulkScope, openReviewScope } from './record-bulk-scope';
import type { recordEnrollment } from './record-enrollment';
import { localMigration } from './record-migrations-local';
import type { MigrationProposal } from './record-migrations-review';
import type { WorkspaceInfo } from './workspace';

const signal = z.instanceof(AbortSignal).optional();
const options = z
  .object({
    signal,
    fromVersion: recordScope.shape.version,
    direction: z.enum(['upgrade', 'rollback']).optional(),
    renames: z.array(migrationRename).max(32).optional(),
  })
  .strict();
type Progress = { completed: number; total: number };
const applyOptions = z
  .object({
    signal,
    onProgress: z
      .custom<(progress: Progress) => void>(fn => typeof fn === 'function')
      .optional(),
  })
  .strict();
type Enrollment = ReturnType<typeof recordEnrollment>;
const stale = () =>
  new PluginError('stale', 'Prepare the current migration again');

/** Each page consumes a single-use decision and an independently refreshed
 * enrollment lease. No job ID, lease or review handle enters the SDK. */
function remoteMigration(
  scope: BulkScope,
  enrollment: Enrollment,
  target: RecordType,
  spec: MigrationSpec
) {
  const { session } = scope;
  let review: RecordReview | undefined;
  let timeoutMs = migrationReviewMs;
  let owner: string | undefined;
  return async (write: boolean) => {
    if (write && !review) throw stale();
    const connected = await enrollment.connect(session, target);
    scope.check();
    const { authority } = connected;
    const key = authority.enrollmentId + '.' + authority.policyVersion;
    if (owner !== undefined && owner !== key) throw stale();
    owner = key;
    const base = { ...connected, type: target.type, version: target.version };
    const request = write
      ? parse(migrationApply, {
          ...base,
          task: { action: 'migration-step', spec },
          review,
        })
      : parse(migrationRequest, {
          ...base,
          task: { action: 'migration-review', spec },
        });
    const response = await session.request(
      pending => {
        scope.check();
        return 'review' in request
          ? session.core.access.applyRecordMigration(
              request,
              pending,
              timeoutMs
            )
          : session.core.access.recordMigration(request, pending);
      },
      write ? timeoutMs : undefined
    );
    scope.check();
    const value = migrationReply.safeParse(response);
    if (!value.success) throw unavailable();
    const reply = value.data;
    enrollment.verify(session, request, reply);
    if (
      reply.type !== target.type ||
      reply.version !== target.version ||
      reply.authority.leaseId !== authority.leaseId ||
      reply.authority.enrollmentId !== authority.enrollmentId ||
      reply.authority.policyVersion !== authority.policyVersion
    )
      throw denied();
    if (reply.result.status === 'error')
      throw new PluginError(
        reply.result.code,
        'The record migration could not continue'
      );
    timeoutMs = migrationStepMs(reply.result.total, reply.result.completed);
    review =
      reply.result.status === 'complete' ? undefined : reply.result.review;
    return reply.result;
  };
}

export function recordMigrations(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: Enrollment,
  confirm?: ConfirmChange
) {
  const held = new Set<string>();
  return {
    async previewMigration(
      ws: WorkspaceInfo,
      type: string,
      raw: z.input<typeof options>
    ) {
      const input = parse(options, raw);
      input.signal?.throwIfAborted();
      const spec = parse(migrationSpec, {
        fromVersion: input.fromVersion,
        direction: input.direction ?? 'upgrade',
        renames: input.renames ?? [],
      });
      const target = definition(type);
      if (
        spec.direction === 'rollback'
          ? spec.fromVersion <= target.version
          : spec.fromVersion >= target.version
      )
        throw new PluginError(
          'version',
          'Check the source and target schema versions'
        );
      if (held.has(type) || held.size >= 4)
        throw new PluginError(
          'busy',
          'Close the current migration preview first'
        );
      const scope = openReviewScope(
        access,
        ws,
        () => {
          held.delete(type);
        },
        ['records.read', 'records.write', 'records.manage'],
        true
      );
      const { session } = scope;
      held.add(type);
      const detach = scope.cancelWith(input.signal);
      let retained = false,
        closed = false,
        running = false;
      const dispose = () => {
        if (closed) return;
        closed = true;
        detach();
        session.signal.removeEventListener('abort', dispose);
        scope.close();
      };
      session.signal.addEventListener('abort', dispose, { once: true });
      const check = () => {
        scope.check();
        if (data.binding.workspace !== session.workspace) throw denied();
        if (session.core.local && !data.binding.canManageWorkspace)
          throw denied();
      };
      try {
        await scope.watch();
        const advance = session.core.local
          ? localMigration(access, scope, target, spec)
          : remoteMigration(scope, enrollment, target, spec);
        const initial = await advance(false);
        check();
        if (
          initial.status !== 'preview' ||
          initial.completed > initial.total ||
          new Set(initial.optional).size !== initial.optional.length
        )
          throw unavailable();
        const { optional, total, completed } = initial;
        const proposal: MigrationProposal = {
          kind: 'record-migration',
          shared: !session.core.local,
          ...spec,
          type,
          toVersion: target.version,
          total,
          completed,
          optional,
        };
        // Each remote page still needs a fresh review ticket. Allow enough
        // wall time to finish a thousand such pages on a slower connection.
        scope.validFor((isLargeMigration(total) ? 15 : 5) * 60_000);
        retained = true;
        return {
          type,
          fromVersion: spec.fromVersion,
          toVersion: target.version,
          direction: spec.direction,
          total,
          completed,
          optional: [...optional],
          renames: spec.renames.map(pair => ({ ...pair })),
          dispose,
          async apply(raw: z.input<typeof applyOptions> = {}) {
            if (closed || running) throw stale();
            const { signal, onProgress } = parse(applyOptions, raw);
            signal?.throwIfAborted();
            running = true;
            const remove = scope.cancelWith(signal);
            try {
              check();
              return await confirmedChange(
                access,
                session,
                confirm,
                async () => ({
                  proposal,
                  authorize: async () => check(),
                  commit: async () => {
                    let count = completed;
                    for (;;) {
                      check();
                      const next = await advance(true);
                      check();
                      if (next.total !== total || next.status === 'preview')
                        throw unavailable();
                      if (next.status === 'complete') {
                        if (count !== total || next.completed !== total)
                          throw unavailable();
                        return 'complete' as const;
                      }
                      if (
                        count >= total ||
                        next.completed !==
                          Math.min(total, count + migrationBatchSize(total))
                      )
                        throw unavailable();
                      count = next.completed;
                      if (onProgress)
                        invoke(
                          () => onProgress({ completed: count, total }),
                          'Migration progress failed'
                        );
                      check();
                    }
                  },
                })
              );
            } finally {
              remove();
              dispose();
            }
          },
        };
      } finally {
        if (!retained) dispose();
      }
    },
  };
}
