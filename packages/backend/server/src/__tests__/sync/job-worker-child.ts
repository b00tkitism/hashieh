// A test-only worker entrypoint. This never starts a listener, resets a
// database, or schedules mail, notification or other delivery services.
import '../../prelude';

import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';

import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';

import { buildAppModule } from '../../app.module';
import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { ExtensionJobWorker } from '../../core/extensions/record-job-worker';
import { ExtensionRecords } from '../../core/extensions/records';
import { ServerRole } from '../../env';
import { ServerConfigHandle } from '../../native';
import { checkJobRecoveryEnvironment } from './job-recovery-environment';

let stage = 'profile';

async function run() {
  checkJobRecoveryEnvironment('worker');
  const [config, active, mode] = process.argv.slice(2);
  if (
    !process.send ||
    globalThis.env.role !== ServerRole.Worker ||
    ![
      'crash',
      'recover',
      'postcommit',
      'verify-event',
      'resume-batch',
    ].includes(mode) ||
    !config ||
    !active ||
    basename(config) !== 'config.json' ||
    dirname(dirname(config)) !== tmpdir() ||
    !basename(dirname(config)).startsWith('affine-server-test-')
  )
    throw new Error('Missing local test context');
  process.once('disconnect', () => process.exit(1));
  stage = 'compile';
  const module = await Test.createTestingModule({
    imports: [buildAppModule(globalThis.env)],
  })
    .overrideProvider(ServerConfigHandle)
    .useFactory({ factory: () => new ServerConfigHandle(config) })
    .compile();
  // compile() wires the same worker providers as the split server. Skipping
  // init() leaves cron stopped, so drain() is the only consumer of this queue.
  // PermissionAccess uses the native runtime. Start only this provider so
  // authorization is current without starting any unrelated scheduled work.
  stage = 'permission-runtime';
  await module.get(BackendRuntimeProvider).start();
  const worker = module.get(ExtensionJobWorker);
  const records = module.get(ExtensionRecords);
  const drain = async () => {
    stage = 'queue';
    const { queued, attempted } = await worker.drain();
    const [job] = await module.get(PrismaClient).$queryRaw<
      {
        state: string;
        reason: string | null;
        attempts: number;
      }[]
    >`SELECT state,reason,attempts FROM extension_jobs WHERE schedule_id=${active}::uuid LIMIT 1`;
    stage = [
      'drained',
      queued,
      attempted,
      job?.state ?? 'none',
      job?.reason ?? 'none',
      job?.attempts ?? 0,
    ].join('/');
  };
  if (mode === 'crash') {
    const perform = records.perform.bind(records);
    records.perform = async (...args) => {
      const result = await perform(...args);
      if (result.status === 'committed' && args[2].origin === active) {
        // The real record and receipt are staged but this outer transaction
        // has not yet finished the job or committed any writes.
        stage = 'staged';
        const [row] = await args[0].$queryRaw<
          { present: boolean }[]
        >`SELECT EXISTS(SELECT 1 FROM extension_record_receipts WHERE operation_id=${result.operationId}::uuid) AS present`;
        if (!row.present) throw new Error('Missing staged receipt');
        process.send?.({ stage });
        await new Promise<never>(() => {});
      }
      return result;
    };
    await drain();
    throw new Error('Expected interrupted job');
  }
  const endQuantum = new Error('End of the second transaction');
  let delivered = 0;
  const execute = worker.execute.bind(worker);
  worker.execute = async claim => {
    if (claim.schedule !== active) return execute(claim);
    delivered++;
    if (mode === 'postcommit') {
      await execute(claim);
      // The record transaction including its job receipt is durable. Do not
      // return success to the drain loop before the parent terminates us.
      stage = 'committed';
      process.send?.({ stage });
      await new Promise<never>(() => {});
    }
    // Two racing deliveries, then a late delivery with the same lease.
    await Promise.all([execute(claim), execute(claim)]);
    await execute(claim);
    if (mode === 'resume-batch') throw endQuantum;
  };
  try {
    await drain();
  } catch (error) {
    if (error !== endQuantum) throw error;
  }
  if (mode === 'postcommit' || delivered !== (mode === 'verify-event' ? 0 : 1))
    throw new Error('Unexpected recovered claim count');
  stage = 'close';
  await module.close();
  process.send({ stage: 'recovered' }, undefined, undefined, () =>
    process.exit(0)
  );
}
run().catch((error: unknown) => {
  const detail = error instanceof Error ? error.name : 'unknown';
  const failure = { stage: 'failed', at: stage, detail };
  if (process.send)
    process.send(failure, undefined, undefined, () => process.exit(1));
  else process.exitCode = 1;
});
