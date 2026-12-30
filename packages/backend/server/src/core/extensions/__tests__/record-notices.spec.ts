import { randomUUID } from 'node:crypto';

import { SchedulerRegistry } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import ava from 'ava';
import Sinon from 'sinon';

import { Mockers } from '../../../__tests__/mocks';
import { createTestingModule } from '../../../__tests__/utils';
import { Models } from '../../../models';
import type { CurrentUser } from '../../auth';
import { BackendRuntimeProvider } from '../../backend-runtime';
import { MailJob } from '../../mail/job';
import { Mailer } from '../../mail/mailer';
import {
  RecordMailPolicy,
  recordMailStatus,
} from '../../mail/record-mail-policy';
import { MailSender } from '../../mail/sender';
import {
  realtimeNotificationRoom,
  RealtimePublisher,
  RealtimeRegistry,
} from '../../realtime';
import { RecordChannels } from '../record-channels';
import { RecordTickets } from '../record-tickets';

const test = ava.serial;
let module: Awaited<ReturnType<typeof createTestingModule>>;
let db: PrismaClient;
test.before(async () => {
  module = await createTestingModule({
    tapModule: builder => {
      builder
        .overrideProvider(Mailer)
        .useClass(Mailer)
        .overrideProvider(MailSender)
        .useValue({
          configured: true,
          send: async () => {
            throw new Error('test sender unavailable');
          },
        });
    },
  });
  db = module.get(PrismaClient);
});
test.afterEach.always(async () => {
  Sinon.restore();
  await db.mailDelivery.deleteMany();
});
test.after.always(async () => {
  await module.close();
});

test('native inbox only reveals current values through an explicit open for the authenticated account', async t => {
  const registry = module.get(RealtimeRegistry);
  const handler = registry.getRequest('notification.records');
  const accountId = randomUUID(),
    id = randomUUID(),
    actorId = randomUUID();
  const user = { id: accountId } as CurrentUser;
  const tickets = module.get(RecordTickets);
  const row = {
    workspaceId: randomUUID(),
    extensionId: 'org.example.records',
    type: 'sample',
    id: randomUUID(),
    values: { title: 'Private notice value' },
  };
  const entry = { id, read: false, at: Date.now() };
  const privateEntry = { ...entry, actorId, row };
  const list = Sinon.stub(tickets, 'list').resolves({
    validUntil: Infinity,
    items: [privateEntry],
    unread: 1,
  });
  const open = Sinon.stub(tickets, 'open').resolves({
    ...row,
    validUntil: Infinity,
  });
  await t.throwsAsync(
    async () =>
      await handler.handle(user, { accountId: actorId, action: 'list' })
  );
  t.true(list.notCalled);
  await t.throwsAsync(
    async () =>
      await handler.handle(user, { accountId: actorId, action: 'open', id })
  );
  t.true(open.notCalled);
  const reply = await handler.handle(user, { accountId, action: 'list' });
  t.deepEqual(reply, {
    accountId,
    action: 'list',
    items: [entry],
    expiresInMs: 120000,
    unread: 1,
    next: undefined,
  });
  t.true(open.notCalled);
  t.deepEqual(await handler.handle(user, { accountId, action: 'open', id }), {
    accountId,
    action: 'open',
    id,
    record: row,
    expiresInMs: 60000,
  });
  open.resolves({ ...row, validUntil: Date.now() - 1 });
  list.resolves({ items: [entry], unread: 1, validUntil: Date.now() - 1 });
  t.deepEqual(await handler.handle(user, { accountId, action: 'list' }), {
    accountId,
    action: 'list',
    items: [],
    unread: 0,
    expiresInMs: 0,
  });
  t.deepEqual(await handler.handle(user, { accountId, action: 'open', id }), {
    accountId,
    action: 'open',
    id,
    record: null,
    expiresInMs: 0,
  });
});

test('native inbox wakeups contain no counters or payloads and only reach the bound account on a change', async t => {
  const registry = module.get(RealtimeRegistry),
    tickets = module.get(RecordTickets);
  const accountId = randomUUID(),
    id = randomUUID();
  const user = { id: accountId } as CurrentUser;
  const handler = registry.getRequest('notification.records');
  const event = registry.getTopic('notification.records.changed');
  t.is(event.room(user, {}), realtimeNotificationRoom(accountId));
  const mark = Sinon.stub(tickets, 'mark').resolves(true);
  const publish = Sinon.stub(module.get(RealtimePublisher), 'publish');
  const input = { accountId, id, action: 'mark' as const, read: true };
  t.deepEqual(await handler.handle(user, input), {
    accountId,
    id,
    action: 'mark',
    changed: true,
  });
  t.deepEqual(publish.firstCall.args, [
    'notification.records.changed',
    {},
    { changed: true },
    { room: realtimeNotificationRoom(accountId) },
  ]);
  mark.resolves(false);
  t.deepEqual(await handler.handle(user, input), {
    accountId,
    id,
    action: 'mark',
    changed: false,
  });
  t.true(publish.calledOnce);
  const claim = Sinon.stub(tickets, 'claimAlert').resolves(false);
  for (const channel of ['desktop', 'mobile'] as const) {
    t.deepEqual(
      await handler.handle(user, { accountId, action: 'alert', channel }),
      { accountId, action: 'alert', show: false }
    );
    t.true(claim.calledWithExactly(accountId, channel));
  }
});

async function setupMail() {
  const user = await module.create(Mockers.User, {
    emailVerifiedAt: new Date(),
    registered: true,
  });
  const runtime = module.get(BackendRuntimeProvider);
  const quota = Sinon.stub(runtime, 'assertMailDeliveryQuotaV1').resolves({
    allowed: true,
    reservationId: randomUUID(),
    mailClass: 'collaboration_notice',
  });
  Sinon.stub(runtime, 'commitMailDeliveryQuotaV1').resolves(true);
  Sinon.stub(runtime, 'releaseMailDeliveryQuotaV1').resolves(true);
  const may = Sinon.stub(module.get(RecordTickets), 'mayEmail').resolves(true);
  const receipt = Sinon.stub(
    module.get(RecordTickets),
    'emailResult'
  ).resolves();
  const send = Sinon.stub(module.get(MailSender), 'send').resolves({
    status: 'accepted',
    retryable: false,
  });
  const ticket = randomUUID(),
    workspace = randomUUID(),
    actor = randomUUID();
  const queue = () =>
    module.get(RecordChannels).email(user.id, ticket, workspace, actor);
  const delivery = () =>
    db.mailDelivery.findFirstOrThrow({
      where: { dedupeKey: 'record-activity:' + ticket },
    });
  const drain = () => module.get(MailJob).processReadyDeliveries();
  return {
    user,
    send,
    receipt,
    may,
    ticket,
    workspace,
    actor,
    quota,
    queue,
    delivery,
    drain,
  };
}

test('authorized record email is deduplicated and shares collaboration limits without including private details', async t => {
  const {
    user,
    send,
    receipt,
    may,
    ticket,
    workspace,
    actor,
    quota,
    queue,
    delivery,
    drain,
  } = await setupMail();
  t.is(await queue(), 'queued');
  t.is(await queue(), 'queued');
  t.true(quota.calledOnce);
  const input = quota.firstCall.args[0];
  t.is(input.mailName, 'Comment');
  t.is(input.metadata.actorUserId, actor);
  t.is(input.metadata.workspaceId, workspace);
  t.is(input.recipient.userId, user.id);
  t.false(input.source?.trusted);
  t.deepEqual((await delivery()).payload, {
    name: 'RecordActivity',
    to: user.email,
    props: {},
  });
  await drain();
  t.true(may.calledThrice);
  t.true(may.alwaysCalledWithExactly(user.id, ticket, user.email));
  t.true(send.calledOnce);
  t.is(send.firstCall.args[0], 'RecordActivity');
  const body = JSON.stringify(send.firstCall.args[1]);
  t.true(body.includes('Open Notifications'));
  for (const secret of [ticket, workspace, user.id, actor])
    t.false(body.includes(secret));
  t.is((await delivery()).status, 'sent');
  t.true(receipt.calledOnceWithExactly(ticket, 'sent'));
});

test('record mail refuses missing authorization, unverified accounts and inactive workers before enqueue', async t => {
  const { user, may, send, quota, queue } = await setupMail();
  may.resolves(false);
  t.is(await queue(), 'disabled');
  may.resolves(true);
  await db.user.update({
    where: { id: user.id },
    data: { emailVerifiedAt: null },
  });
  t.is(await queue(), 'disabled');
  t.true(may.calledOnce);
  t.true(quota.notCalled);
  t.true(send.notCalled);
  const policy = new RecordMailPolicy(db);
  const guard = policy.register(async () => true);
  guard();
  await t.throwsAsync(policy.recipient(user.id, randomUUID()));
});

for (const mode of ['revoked', 'address', 'offline'] as const) {
  test(
    'record mail rechecks authorization after queueing for ' + mode,
    async t => {
      const { user, may, send, queue, delivery, drain, receipt, ticket } =
        await setupMail();
      t.is(await queue(), 'queued');
      if (mode === 'revoked') may.resolves(false);
      if (mode === 'address')
        await db.user.update({
          where: { id: user.id },
          data: { email: randomUUID() + '@example.invalid' },
        });
      if (mode === 'offline') may.rejects(new Error('synthetic outage'));
      await drain();
      const row = await delivery();
      t.true(send.notCalled);
      t.is(row.status, mode === 'offline' ? 'retry_wait' : 'skipped');
      t.is(
        row.lastErrorCode,
        mode === 'offline'
          ? 'record_access_unavailable'
          : 'record_access_changed'
      );
      if (mode === 'offline') {
        t.true(receipt.notCalled);
        may.resolves(false);
        await db.mailDelivery.update({
          where: { id: row.id },
          data: { sendAfter: new Date(0) },
        });
        await drain();
        t.is((await delivery()).status, 'skipped');
        t.true(send.notCalled);
      }
      t.true(receipt.calledOnceWithExactly(ticket, 'revoked'));
    }
  );
}

test('native terminal rejection is recorded once without retrying an external send', async t => {
  const { ticket, send, receipt, queue, drain, delivery } = await setupMail();
  send.resolves({
    status: 'rejected',
    retryable: false,
    errorCode: 'test_refused',
  });
  t.is(await queue(), 'queued');
  await drain();
  await drain();
  t.is((await delivery()).status, 'failed');
  t.true(receipt.calledOnceWithExactly(ticket, 'failed'));
  t.true(send.calledOnce);
});

test('native quarantine withdraws an attempt while its authorization is being checked', async t => {
  const { ticket, send, receipt, queue, drain, delivery, may } =
    await setupMail();
  t.is(await queue(), 'queued');
  const row = await delivery();
  may.callsFake(async () => {
    await module
      .get(Models)
      .mailDelivery.cancelById(row.id, 'workspace_quarantined');
    return true;
  });
  await drain();
  t.true(send.notCalled);
  t.is((await delivery()).status, 'canceled');
  t.true(receipt.calledOnceWithExactly(ticket, 'revoked'));
});

test('native reconciliation distinguishes authorization loss from operational refusal', t => {
  for (const status of ['sending', 'queued', 'retry_wait', 'unknown'])
    t.is(recordMailStatus(status, null), undefined);
  t.is(recordMailStatus('sent', null), 'sent');
  t.is(recordMailStatus('failed', 'expired'), 'failed');
  t.is(recordMailStatus('failed', 'record_access_unavailable'), 'failed');
  t.is(recordMailStatus('canceled', 'actor_quarantined'), 'revoked');
  t.is(recordMailStatus('canceled', 'quota_commit_failed'), 'failed');
  t.is(recordMailStatus('skipped', 'disabled_recipient'), 'revoked');
  t.is(recordMailStatus('skipped', 'record_access_changed'), 'revoked');
  t.is(recordMailStatus('skipped', 'quota_denied'), 'failed');
  t.is(recordMailStatus('skipped', 'missing_payload'), 'failed');
});

for (const late of ['allow', 'deny', 'offline'] as const) {
  test(
    'native mail ignores a stale ' +
      late +
      ' after the same worker reclaims a newer attempt',
    async t => {
      const { send, receipt, queue, drain, delivery, may } = await setupMail();
      t.is(await queue(), 'queued');
      const row = await delivery();
      may.callsFake(async () => {
        await db.mailDelivery.update({
          where: { id: row.id },
          data: {
            attemptCount: { increment: 1 },
            lockedUntil: new Date(Date.now() + 30000),
          },
        });
        if (late === 'offline') throw new Error('test outage');
        return late === 'allow';
      });
      await drain();
      const live = await delivery();
      t.true(send.notCalled);
      t.is(live.status, 'sending');
      t.is(live.attemptCount, 2);
      t.true(receipt.notCalled);
    }
  );
}

test('native mail cron skips overlapping ticks and accepts the next tick after completion', async t => {
  const cron = module.get(SchedulerRegistry).getCronJob('mail.delivery.drain');
  await cron.stop();
  const gate = Promise.withResolvers<number>();
  const run = Sinon.stub(module.get(MailJob), 'processReadyDeliveries').returns(
    gate.promise
  );
  const first = cron.fireOnTick();
  try {
    await cron.fireOnTick();
    t.true(run.calledOnce);
  } finally {
    gate.resolve(0);
    await first;
  }
  await cron.fireOnTick();
  t.true(run.calledTwice);
});
