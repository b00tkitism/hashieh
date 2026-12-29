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
import { RecordConnections } from './record-connections';
import { planActions } from './record-job-actions';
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
        if (task.action === 'schedules')
          return listSchedules(tx, rights, task.first, task.after);
        if (task.action === 'job-runs')
          return runs(tx, rights, task.id, task.first, task.after);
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
    if (prior && (change.kind === 'retry' || change.kind === 'resume')) {
      const scope = durableScope.safeParse(prior.row.scope);
      if (
        !scope.success ||
        !identifies(scope.data.identity, current.identity) ||
        scope.data.enrollmentId !== current.enrollmentId ||
        scope.data.policyVersion !== current.policyVersion ||
        scope.data.generation !== current.generation ||
        scope.data.type !== current.type ||
        scope.data.version !== current.version
      )
        return stale;
      pinned = definition.parse(prior.row.definition);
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
      const denied = await availableSchedule(tx, rights, change.id);
      if (denied) return denied;
    }
    const ready = draft
      ? await planActions(tx, rights, draft, this.records, this.connections)
      : undefined;
    if (ready && ready.status !== 'ready')
      return ready.status === 'error' ? ready : invalid;
    if (
      pinned &&
      JSON.stringify(pinned.destinations) !==
        JSON.stringify(ready?.definition.destinations)
    )
      return stale;
    const targets = ready?.targets ?? [];
    // Bind the review to the entire action, its owner, current generation,
    // those managed destinations and the observed job state.
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          'record-job',
          current,
          change,
          ready?.definition,
          targets,
          prior?.row.state,
          prior?.job?.state,
          prior?.job?.attempts,
          prior?.job?.lease_id,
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
      change.kind === 'schedule' && ready
        ? await createSchedule(tx, rights, change.id, current, ready.definition)
        : prior && change.kind !== 'schedule'
          ? await control(tx, prior.row, change.kind, prior.job)
          : invalid;
    this.authority.checkDeadline(deadline);
    return result;
  }
}
