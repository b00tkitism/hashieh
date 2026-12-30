import { isDeepStrictEqual } from 'node:util';

import { createRetryKey } from '@affine/realtime/record-commit';
import {
  chainLimits,
  type ChainReview,
  type ChainStop,
  type JobDraft,
  type JobTrigger,
} from '@affine/realtime/record-jobs';

import { durableScope, scopeFor, type Transaction } from './authority';
import { forbidden, type RecordRights, stale } from './permissions';
import { withinLocations } from './record-authorization-inputs';
import {
  eventNamespace,
  type EventRow,
  eventValues,
  mayReadEvent,
} from './record-job-input';
import { type Lineage } from './record-job-lineage';
import { chargeSchedule } from './record-job-quota';
import {
  auditJob,
  definition,
  invalid,
  type JobRow,
  type ScheduleRow,
  triggerFull,
} from './record-job-store';
import { quotaOf } from './record-quota';

type Ref = NonNullable<JobTrigger['downstream']>[number];

// Both sides opt in. A revision token from another account, release,
// workspace, or record type cannot name an eligible destination.
async function destination(tx: Transaction, rights: RecordRights, ref: Ref) {
  const { workspaceId, extensionId, accountId } = rights.identity;
  const [row] = await tx.$queryRaw<
    ScheduleRow[]
  >`SELECT * FROM extension_schedules
    WHERE id=${ref.id}::uuid AND revision=${ref.revision}::uuid
      AND workspace_id=${workspaceId} AND extension_id=${extensionId}
      AND owner_id=${accountId} AND type_id=${rights.schema.type}
      AND state='active' AND plan_kind='event' AND expires_at>clock_timestamp() FOR UPDATE`;
  if (!row) return stale;
  const config = definition.safeParse(row.definition);
  const principal = durableScope.safeParse(row.scope);
  if (!config.success || !config.data.draft.trigger?.chainOnly) return stale;
  const trigger = config.data.draft.trigger;
  if (
    !principal.success ||
    !isDeepStrictEqual(principal.data, scopeFor(rights)) ||
    !withinLocations(rights.access.scopes, row.dependencies) ||
    !mayReadEvent(rights, trigger)
  )
    return forbidden;
  return { status: 'ok' as const, row, trigger, config: config.data };
}

/** Show only action kinds and grant requirements. Never copy a linked
 * rule's record values, connection details, predicates or scope into a new
 * review. Earlier links already hold their own reviewed requirements. */
export async function reviewLinks(
  tx: Transaction,
  rights: RecordRights,
  source: string,
  draft: JobDraft
) {
  const downstream: ChainReview[] = [];
  for (const ref of draft.trigger?.downstream ?? []) {
    if (ref.id === source) return invalid;
    const dest = await destination(tx, rights, ref);
    if (dest.status !== 'ok') return dest;
    const requires = new Set<ChainReview['requires'][number]>();
    const steps: ChainReview['steps'] = [];
    for (const step of dest.config.draft.steps) {
      if (step.kind === 'update') return invalid;
      steps.push(step.kind);
      if (step.kind === 'notify' || step.kind === 'request')
        requires.add(step.kind);
      if ('map' in step && step.map) requires.add('share');
    }
    for (const linked of dest.config.downstream ?? [])
      for (const grant of linked.requires) requires.add(grant);
    downstream.push({ ...ref, steps, requires: [...requires].sort() });
  }
  return { status: 'ok' as const, downstream };
}

async function stop(tx: Transaction, job: JobRow, reason: ChainStop) {
  await tx.$executeRaw`UPDATE extension_jobs
    SET chain=jsonb_set(chain,'{stop}',to_jsonb(${reason}::text))
    WHERE id=${job.id}::uuid AND chain->>'stop' IS NULL`;
}

/** Called only inside the parent's commit. The enrollment writer lock
 * serializes siblings and cancellations. The unique schedule/event index
 * and the parent's claim fence make re-delivery a no-op. Each child is a
 * regular job with its own principal and a fresh execution-time check. */
export async function continueExecution(
  tx: Transaction,
  rights: RecordRights,
  row: ScheduleRow,
  job: JobRow,
  draft: JobDraft,
  chain: Lineage,
  operation: string
) {
  const links = draft.trigger?.downstream;
  if (!links || !job.source_event) return;
  if (chain.path.length >= chainLimits.depth) return stop(tx, job, 'depth');
  if (Date.now() >= chain.until) return stop(tx, job, 'deadline');
  const events = await tx.$queryRaw<EventRow[]>`
    SELECT position,event_id,record_id,occurred_at,action,prior,current_value
    FROM extension_record_events WHERE ${eventNamespace(rights)}
      AND operation_id=${operation}::uuid AND origin_id=${row.id}::uuid AND triggered
    ORDER BY position LIMIT 8 FOR SHARE`;
  if (!events.length) return;
  const [reserved] = await tx.$queryRaw<{ actions: number }[]>`
    SELECT coalesce(sum((chain->>'actions')::int),0)::int AS actions
    FROM extension_jobs WHERE chain IS NOT NULL AND chain->>'execution'=${chain.execution}`;
  let actions = reserved.actions,
    children = 0;
  for (const link of links) {
    if (chain.path.includes(link.id)) {
      await stop(tx, job, 'loop');
      continue;
    }
    const selected = await destination(tx, rights, link);
    if (selected.status !== 'ok') {
      await stop(
        tx,
        job,
        selected.code === 'permission_denied' ? 'permission_denied' : 'changed'
      );
      continue;
    }
    const { row: target, trigger, config } = selected;
    const next = config.draft;
    for (const event of events) {
      const time = event.occurred_at.getTime();
      if (time < next.startAt || !eventValues(rights, trigger, event)) continue;
      if (children >= chainLimits.fanout) return stop(tx, job, 'fanout');
      if (actions + next.steps.length > chainLimits.actions) {
        await stop(tx, job, 'actions');
        break;
      }
      const due = time + (trigger.delayMinutes ?? 0) * 60000;
      const expires = Math.min(chain.until, target.expires_at.getTime());
      if (Math.max(due, Date.now()) >= expires) {
        await stop(tx, job, 'deadline');
        continue;
      }
      if (await triggerFull(tx, target.id)) {
        await stop(tx, job, 'quota');
        break;
      }
      if (
        !(await chargeSchedule(tx, rights.identity, quotaOf(rights).jobsPerDay))
      )
        return stop(tx, job, 'quota');
      const child: Lineage = {
        execution: chain.execution,
        rootEvent: chain.rootEvent,
        parentEvent: job.source_event,
        parentRun: job.id,
        ruleRevision: target.revision,
        path: [...chain.path, target.id],
        actions: next.steps.length,
        until: chain.until,
      };
      const id = createRetryKey();
      const scheduled = new Date(due);
      await tx.$executeRaw`INSERT INTO extension_jobs
        (id,schedule_id,source_event,due_at,available_at,expires_at,attempt_limit,state,chain)
        VALUES(${id}::uuid,${target.id}::uuid,${event.event_id}::uuid,${scheduled},
          greatest(clock_timestamp(),${scheduled}),${new Date(expires)},${next.attempts},'waiting',${JSON.stringify(child)}::jsonb)`;
      await auditJob(tx, target, 'queued', { id, attempts: 0 });
      children++;
      actions += next.steps.length;
    }
  }
}
