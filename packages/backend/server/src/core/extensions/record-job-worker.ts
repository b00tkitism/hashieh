import { isDeepStrictEqual } from 'node:util';

import type { JobReason } from '@affine/realtime/record-jobs';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';

import { durableScope, ExtensionAuthority, scopeFor } from './authority';
import { withinLocations } from './record-authorization-inputs';
import { RecordConnections } from './record-connections';
import { planActions } from './record-job-actions';
import { executeBatch } from './record-job-batch';
import { continueExecution } from './record-job-chain';
import { lineage } from './record-job-lineage';
import {
  type Claim,
  claimJob,
  finishJob,
  lockedClaim,
  LostClaim,
  scheduleDue,
} from './record-job-queue';
import { JobAccessLost } from './record-job-rights';
import { accessible, definition } from './record-job-store';
import { scheduleTriggered } from './record-job-trigger';
import { ExtensionRecords } from './records';

@Injectable()
export class ExtensionJobWorker {
  private readonly logger = new Logger(ExtensionJobWorker.name);
  constructor(
    private readonly db: PrismaClient,
    private readonly authority: ExtensionAuthority,
    private readonly records: ExtensionRecords,
    private readonly connections: RecordConnections
  ) {}
  private async failure(claim: Claim, reason: JobReason) {
    await this.db.$transaction(async tx => {
      const held = await lockedClaim(tx, claim);
      if (held)
        await finishJob(
          tx,
          held.row,
          held.job,
          held.job.expires_at.getTime() <= Date.now() ? 'expired' : reason
        );
    });
  }
  /** Resolve the exact owner under native and workspace policy locks.
   * A lost acknowledgment after commit cannot put a completed row back
   * on the queue because failure() also requires the live claim. */
  async execute(claim: Claim) {
    try {
      const scope = durableScope.safeParse(claim.scope);
      if (!scope.success) return await this.failure(claim, 'disabled');
      const result = await this.authority.background(
        scope.data,
        async (tx, rights) => {
          const held = await lockedClaim(tx, claim);
          if (!held) return { status: 'lost' } as const;
          const { row, job } = held;
          const principal = durableScope.safeParse(row.scope);
          const data = definition.safeParse(row.definition);
          const lineageResult = job.chain
            ? lineage.safeParse(job.chain)
            : undefined;
          const chain = lineageResult?.success ? lineageResult.data : undefined;
          const trigger = data.success ? data.data.draft.trigger : undefined;
          if (
            !principal.success ||
            !data.success ||
            !isDeepStrictEqual(principal.data, scopeFor(rights)) ||
            !withinLocations(rights.access.scopes, row.dependencies) ||
            row.owner_id !== rights.identity.accountId ||
            row.type_id !== rights.schema.type ||
            !accessible(rights) ||
            !!data.data.draft.batch !== !!job.total ||
            !!data.data.draft.trigger !== !!job.source_event ||
            (!!job.chain && !chain) ||
            !!chain !== !!(trigger?.chainOnly || trigger?.downstream) ||
            (chain &&
              (chain.path.at(-1) !== row.id ||
                chain.actions !== data.data.draft.steps.length ||
                !!chain.parentRun !== !!trigger?.chainOnly ||
                (!chain.parentRun && chain.rootEvent !== job.source_event) ||
                job.expires_at.getTime() > chain.until ||
                chain.stop === 'cancelled'))
          ) {
            await finishJob(tx, row, job, 'disabled');
          } else if (
            job.expires_at.getTime() <= Date.now() ||
            row.expires_at.getTime() <= Date.now()
          ) {
            await finishJob(tx, row, job, 'expired');
          } else if (data.data.draft.batch) {
            await executeBatch(
              tx,
              rights,
              data.data.draft.batch,
              this.records,
              row,
              job
            );
          } else {
            const run = await planActions(
              tx,
              rights,
              data.data.draft,
              this.records,
              this.connections,
              {
                id: job.id,
                origin: row.id,
                destinations: data.data.destinations,
                event: job.source_event,
              }
            );
            if (run.status === 'ready')
              throw new Error('Review returned in background operation');
            if (run.status === 'committed') {
              if (chain && run.operationId)
                await continueExecution(
                  tx,
                  rights,
                  row,
                  job,
                  data.data.draft,
                  chain,
                  run.operationId
                );
              await finishJob(tx, row, job, undefined, run.operationId);
            } else
              await finishJob(
                tx,
                row,
                job,
                run.status === 'skipped' ? 'condition' : run.code
              );
          }
          return { status: 'finished' } as const;
        },
        { kind: 'schedule', id: claim.schedule }
      );
      if (result.status === 'error') await this.failure(claim, result.code);
    } catch (error) {
      if (error instanceof LostClaim) return;
      if (error instanceof JobAccessLost)
        return this.failure(claim, 'permission_denied');
      // Keep database, network and service details out of user-visible
      // history. A crash here is recovered by the expiring claim itself.
      this.logger.warn('A scheduled extension action could not finish');
      await this.failure(claim, 'unavailable');
    }
  }
  @Cron(CronExpression.EVERY_10_SECONDS, {
    name: 'extensions.jobs.drain',
    waitForCompletion: true,
  })
  async drain() {
    let queued = 0,
      attempted = 0;
    for (let i = 0; i < 16; i++) {
      if (!(await scheduleDue(this.db))) break;
      queued++;
    }
    // The trigger scan has its own budget so unrelated time-based work
    // remains eligible even while a backlog of committed events drains.
    for (let i = 0; i < 16; i++) {
      if (!(await scheduleTriggered(this.db, this.authority))) break;
      queued++;
    }
    for (let i = 0; i < 16; i++) {
      const claim = await claimJob(this.db);
      if (claim === undefined) break;
      if (claim) await this.execute(claim);
      attempted++;
    }
    return { queued, attempted };
  }
}
