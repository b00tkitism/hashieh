import { createHash } from 'node:crypto';

import {
  type JobApply,
  jobApply,
  type JobChange,
  jobDuration,
  type JobReply,
  type JobRequest,
  jobRequest,
} from '@affine/realtime/record-jobs';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';

import { RealtimeRegistry } from '../realtime/registry';
import {
  durableScope,
  ExtensionAuthority,
  identifies,
  identityOf,
  scopeFor,
  type Transaction,
} from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';
import { scheduleInputs, withinLocations } from './record-authorization-inputs';
import { RecordConnections } from './record-connections';
import { planActions } from './record-job-actions';
import { previewBatch } from './record-job-batch';
import { reviewLinks } from './record-job-chain';
import {
  accessible,
  availableSchedule,
  control,
  createSchedule,
  definition,
  invalid,
  listSchedules,
  runs,
  target,
} from './record-job-store';
import { upcoming } from './record-job-time';
import { replayEvents, replayPosition } from './record-job-trigger';
import { ExtensionRecords } from './records';

type Result = JobReply['result'];
@Injectable()
export class WorkspaceRecordJobs implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords,
    private readonly connections: RecordConnections,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.jobs',
      input: jobRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.jobs.apply',
      input: jobApply,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }
  async run(
    actor: string,
    input: JobRequest | JobApply,
    connection?: string
  ): Promise<JobReply> {
    const { authority, type, version, task } = input;
    const result = await this.authority.run<Result>(
      actor,
      input,
      connection,
      async (tx, rights) => {
        if (!connection || !accessible(rights)) return forbidden;
        if (task.action === 'job-occurrences') {
          return {
            status: 'occurrences',
            items: upcoming(task.calendar, task.first, task.after),
          };
        }
        if (task.action === 'schedules')
          return listSchedules(tx, rights, task.first, task.after);
        if (task.action === 'job-runs')
          return runs(
            tx,
            rights,
            task.id,
            task.first,
            task.after,
            task.summary
          );
        return this.review(
          tx,
          rights,
          task.change,
          connection,
          'review' in input ? input.review : undefined
        );
      }
    );
    return { ...identityOf(input), authority, type, version, result };
  }

  private async review(
    tx: Transaction,
    rights: RecordRights,
    change: JobChange,
    connection: string,
    ticket?: JobApply['review']
  ): Promise<Result> {
    const current = scopeFor(rights);
    const prior =
      change.kind === 'schedule' ? undefined : await target(tx, rights, change);
    if (prior && prior.status !== 'ok') return prior;
    let draft = change.kind === 'schedule' ? change.draft : undefined;
    let pinned: ReturnType<typeof definition.parse> | undefined;
    if (
      prior &&
      (change.kind === 'retry' ||
        change.kind === 'resume' ||
        change.kind === 'replay')
    ) {
      const scope = durableScope.safeParse(prior.row.scope);
      if (
        !scope.success ||
        !identifies(scope.data.identity, current.identity) ||
        !withinLocations(rights.access.scopes, prior.row.dependencies) ||
        scope.data.enrollmentId !== current.enrollmentId ||
        scope.data.policyVersion !== current.policyVersion ||
        scope.data.generation !== current.generation ||
        scope.data.type !== current.type ||
        scope.data.version !== current.version
      )
        return stale;
      const candidate = definition.safeParse(prior.row.definition);
      if (!candidate.success) return stale;
      pinned = candidate.data;
      draft = pinned.draft;
    }
    if (change.kind === 'schedule') {
      const { startAt, expiresAt } = change.draft;
      if (
        startAt < Date.now() - 3600000 ||
        expiresAt <= Date.now() ||
        expiresAt > Date.now() + jobDuration
      )
        return invalid;
      if (!draft?.trigger && !upcoming(change.draft, 1).length) return invalid;
      const denied = await availableSchedule(tx, rights, change.id);
      if (denied) return denied;
    }
    let marker: bigint | undefined;
    if (change.kind === 'replay') {
      if (!draft?.trigger || draft.trigger.chainOnly) return invalid;
      marker = await replayPosition(tx, rights, draft.trigger, change.after);
      if (
        marker === undefined ||
        !prior ||
        prior.row.event_cursor === null ||
        marker > prior.row.event_cursor
      )
        return stale;
    }
    const ready = draft
      ? draft.batch
        ? ((await previewBatch(
            tx,
            rights,
            draft.batch,
            this.records,
            prior?.job?.completed
          )) ?? {
            status: 'ready' as const,
            definition: { draft, destinations: [] },
            targets: [],
          })
        : await planActions(tx, rights, draft, this.records, this.connections)
      : undefined;
    if (ready && ready.status !== 'ready')
      return ready.status === 'error' ? ready : invalid;
    if (
      pinned &&
      JSON.stringify(pinned.destinations) !==
        JSON.stringify(ready?.definition.destinations)
    )
      return stale;
    const links = draft?.trigger?.downstream
      ? await reviewLinks(tx, rights, change.id, draft)
      : undefined;
    if (links && links.status !== 'ok') return links;
    const downstream = links?.downstream;
    if (
      pinned &&
      JSON.stringify(pinned.downstream) !== JSON.stringify(downstream)
    )
      return stale;
    const reviewed = ready
      ? { ...ready.definition, ...(downstream ? { downstream } : {}) }
      : undefined;
    const targets = ready?.targets ?? [];
    // Bind the review to the entire action, its owner, current generation,
    // those managed destinations and the observed job state.
    const reviewedJob =
      change.kind === 'cancelRun' && prior?.row.plan_kind === 'batch'
        ? undefined
        : prior?.job;
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          'record-job',
          current,
          change,
          draft ? scheduleInputs(rights, draft) : undefined,
          reviewed,
          targets,
          prior?.row.state,
          reviewedJob?.state,
          reviewedJob?.attempts,
          reviewedJob?.lease_id,
          reviewedJob?.completed,
          marker?.toString(),
        ])
      )
      .digest('hex');
    const generation = rights.access.generation;
    if (!ticket) {
      const now = Date.now();
      const deadline = Math.min(
        now + 120000,
        rights.until,
        draft?.expiresAt ?? Infinity
      );
      if (deadline <= now) return stale;
      const review = this.authority.reserve(
        connection,
        generation,
        hash,
        deadline
      );
      if (!review) return limit;
      return {
        status: 'review',
        review,
        validFor: deadline - now,
        ...(draft ? { draft } : {}),
        ...(downstream ? { downstream } : {}),
        targets,
      };
    }
    const deadline = this.authority.consume(
      connection,
      generation,
      hash,
      ticket
    );
    if (!deadline) return stale;
    const result =
      change.kind === 'schedule' && reviewed
        ? await createSchedule(tx, rights, change.id, current, reviewed)
        : prior && change.kind !== 'schedule'
          ? change.kind === 'replay' && marker !== undefined
            ? await replayEvents(tx, rights, prior.row, marker)
            : await control(tx, prior.row, change.kind, prior.job)
          : invalid;
    this.authority.checkDeadline(deadline);
    return result;
  }
}
