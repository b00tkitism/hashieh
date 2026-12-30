import { fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import type { PrismaClient } from '@prisma/client';
import type { ExecutionContext } from 'ava';

import { getDefaultConfig } from '../../base/config/register';
import {
  applyTestConfigOverrides,
  createTestRuntimeConfig,
} from '../utils/runtime-config';
import { checkJobRecoveryEnvironment } from './job-recovery-environment';

const loader = new URL(
  '../../../../../../tools/cli/register.js',
  import.meta.url
);
const childPath = new URL('./job-worker-child.ts', import.meta.url);

async function consume(
  config: string,
  active: string,
  mode: 'crash' | 'recover' | 'postcommit' | 'verify-event' | 'resume-batch'
) {
  checkJobRecoveryEnvironment('sync');
  const stopAt =
    mode === 'crash'
      ? 'staged'
      : mode === 'postcommit'
        ? 'committed'
        : undefined;
  const child = fork(childPath, [config, active, mode], {
    execArgv: ['--import=' + loader.href],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, SERVER_FLAVOR: 'worker' },
  });
  const result = await new Promise<number>((resolve, reject) => {
    let stage = 'start';
    let failed = false;
    const stopChild = () => {
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    };
    const timeout = setTimeout(() => {
      failed = true;
      stage = 'deadline';
      stopChild();
    }, 60_000);
    child.once('error', () => {
      failed = true;
      stage = 'fork';
      stopChild();
    });
    child.on(
      'message',
      (event: { stage: string; at?: string; detail?: string }) => {
        if (event.stage === 'failed') {
          failed = true;
          stage = event.at + ' / ' + event.detail;
          return;
        }
        stage = event.stage;
        if (stopAt && stage === stopAt) stopChild();
      }
    );
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      const expected = stopAt
        ? stage === stopAt && signal === 'SIGKILL'
        : stage === 'recovered' && code === 0;
      if (!failed && expected && child.pid) resolve(child.pid);
      else
        reject(
          new Error(
            'Split worker ' +
              mode +
              ' failed at ' +
              stage +
              ' (' +
              String(signal ?? code) +
              ')'
          )
        );
    });
  });
  return result;
}

export async function assertPostcommitRestart(
  t: ExecutionContext,
  active: string,
  recovery: 'verify-event' | 'resume-batch',
  checkpoint: () => Promise<void>
) {
  checkJobRecoveryEnvironment('sync');
  const defaults = getDefaultConfig();
  if (defaults.db.datasourceUrl !== process.env.DATABASE_URL)
    throw new Error('Unexpected split worker database');
  const config = await createTestRuntimeConfig(
    defaults.db.datasourceUrl,
    defaults.indexer
  );
  try {
    applyTestConfigOverrides(config.configPath);
    const first = await consume(config.configPath, active, 'postcommit');
    await checkpoint();
    const next = await consume(config.configPath, active, recovery);
    t.not(first, next);
  } finally {
    await config.cleanup();
  }
}

export async function assertWorkerRecovery(
  t: ExecutionContext,
  db: PrismaClient,
  workspaceId: string,
  active: string,
  revoked: string
) {
  checkJobRecoveryEnvironment('sync');
  const defaults = getDefaultConfig();
  if (defaults.db.datasourceUrl !== process.env.DATABASE_URL)
    throw new Error('Unexpected split worker database');
  const config = await createTestRuntimeConfig(
    defaults.db.datasourceUrl,
    defaults.indexer
  );
  try {
    applyTestConfigOverrides(config.configPath);
    const first = await consume(config.configPath, active, 'crash');
    const [claim] = await db.$queryRaw<
      { job: string; delay: number; state: string; attempts: number }[]
    >`SELECT id AS job, state, attempts,
        greatest(0,ceil(extract(epoch FROM available_at-clock_timestamp())*1000))::int AS delay
      FROM extension_jobs WHERE schedule_id=${active}::uuid`;
    if (
      !claim ||
      claim.state !== 'running' ||
      claim.attempts !== 1 ||
      claim.delay < 0 ||
      claim.delay > 46_000
    )
      throw new Error('The killed worker did not leave a recoverable claim');
    t.deepEqual(
      await db.$queryRaw`SELECT 1 FROM extension_records WHERE workspace_id=${workspaceId}`,
      []
    );
    t.deepEqual(
      await db.$queryRaw`SELECT 1 FROM extension_record_receipts WHERE retry_key=${claim.job}::uuid`,
      []
    );
    t.deepEqual(
      await db.$queryRaw`SELECT 1 FROM extension_job_effects WHERE job_id=${claim.job}::uuid`,
      []
    );
    // Use PostgreSQL's real lease clock. No manual mutation of schedule,
    // revision, claim, attempt counter or expiry is allowed in this test.
    await delay(claim.delay + 100);
    const replacement = await consume(config.configPath, active, 'recover');
    t.not(first, replacement);
    const [outcome] = await db.$queryRaw<
      {
        state: string;
        attempts: number;
        effects: number;
        changes: number;
        receipts: number;
        audits: number;
      }[]
    >`SELECT state,attempts,
      (SELECT count(*)::int FROM extension_job_effects WHERE job_id=j.id) AS effects,
      (SELECT count(*)::int FROM extension_record_events WHERE operation_id=j.operation_id AND origin_id=j.schedule_id) AS changes,
      (SELECT count(*)::int FROM extension_record_receipts WHERE retry_key=j.id AND operation_id=j.operation_id) AS receipts,
      (SELECT count(*)::int FROM extension_record_audit WHERE operation_id=j.operation_id) AS audits
      FROM extension_jobs j WHERE j.id=${claim.job}::uuid`;
    t.deepEqual(outcome, {
      state: 'completed',
      attempts: 2,
      effects: 1,
      changes: 1,
      receipts: 1,
      audits: 1,
    });
    t.deepEqual(
      await db.$queryRaw`SELECT action,attempt FROM extension_job_audit WHERE job_id=${claim.job}::uuid ORDER BY seq`,
      [
        { action: 'queued', attempt: 0 },
        { action: 'claim', attempt: 1 },
        { action: 'abandoned', attempt: 1 },
        { action: 'claim', attempt: 2 },
        { action: 'complete', attempt: 2 },
      ]
    );
    t.deepEqual(
      await db.$queryRaw`SELECT fields->>'code' AS code FROM extension_records WHERE workspace_id=${workspaceId}`,
      [{ code: 'recovered-once' }]
    );
    t.deepEqual(
      await db.$queryRaw`SELECT state FROM extension_schedules WHERE id=${revoked}::uuid`,
      [{ state: 'revoked' }]
    );
    t.deepEqual(
      await db.$queryRaw`SELECT j.state,j.operation_id FROM extension_jobs j WHERE schedule_id=${revoked}::uuid`,
      [{ state: 'revoked', operation_id: null }]
    );
    t.deepEqual(
      await db.$queryRaw`SELECT 1 FROM extension_job_effects e JOIN extension_jobs j ON j.id=e.job_id WHERE j.schedule_id=${revoked}::uuid`,
      []
    );
  } finally {
    await config.cleanup();
  }
}
