import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import type {
  DirectGrantChange,
  DocumentGrantReview,
  HistoryReview,
  InvitationAction,
  InvitationDays,
  InvitationReview,
  MentionRequest,
  MentionReview,
  PublicLinkAction,
  PublicLinkReview,
  RealtimeRequestName,
  RealtimeRequestOutputOf,
  TrashReview,
} from '@affine/realtime';
import { createRetryKey } from '@affine/realtime/record-commit';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Prisma, PrismaClient } from '@prisma/client';
import ava, { type ExecutionContext } from 'ava';
import Sinon from 'sinon';
import { io, type Socket as SocketIOClient } from 'socket.io-client';
import {
  applyUpdate,
  Array as YArray,
  Doc,
  encodeStateAsUpdate,
  encodeStateVector,
  Map as YMap,
  Text as YText,
} from 'yjs';

import {
  Cache,
  CANARY_CLIENT_VERSION_MAX_AGE_DAYS,
  EventBus,
} from '../../base';
import { BackendRuntimeProvider } from '../../core/backend-runtime';
import { DocReader } from '../../core/doc';
import {
  durableScope,
  ExtensionAuthority,
} from '../../core/extensions/authority';
import { RecordChannels } from '../../core/extensions/record-channels';
import { ConnectionTransport } from '../../core/extensions/record-connection-profiles';
import { RecordConnections } from '../../core/extensions/record-connections';
import { claimDelivery } from '../../core/extensions/record-delivery-queue';
import { ExtensionDeliveryWorker } from '../../core/extensions/record-delivery-worker';
import {
  expandDeliveries,
  nextDeliveryDay,
} from '../../core/extensions/record-fanout';
import {
  claimJob,
  finishJob,
  lockedClaim,
  scheduleDue,
} from '../../core/extensions/record-job-queue';
import { ExtensionJobWorker } from '../../core/extensions/record-job-worker';
import { reconcileRecordMail } from '../../core/extensions/record-mail-receipts';
import { RecordPushDevices } from '../../core/extensions/record-push-devices';
import { RecordPushTransport } from '../../core/extensions/record-push-transport';
import { RecordTickets } from '../../core/extensions/record-tickets';
import { ExtensionRecords } from '../../core/extensions/records';
import { ExtensionMaintenance } from '../../core/extensions/worker';
import { PermissionService } from '../../core/permission';
import { WorkspaceInvitationLinks } from '../../core/workspaces/invitation-links';
import {
  DocRole,
  Models,
  WorkspaceMemberStatus,
  WorkspaceRole,
} from '../../models';
import { addDocToRootDoc } from '../../native';
import { createTestingApp, TestingApp } from '../utils';
import { checkJobRecoveryEnvironment } from './job-recovery-environment';
import { registerAuthorizationCases } from './record-authorization-cases';
import { registerCapacityCases } from './record-capacity-cases';
import { registerRecordClientCases } from './record-client-cases';
import { registerConnectionCases } from './record-connection-cases';
import { registerDeliveryCases } from './record-delivery-cases';
import { registerExpandedCases } from './record-expanded-approvals';
import { registerMixedCases } from './record-mixed-cases';
import { registerNativePushCases } from './record-native-push-cases';
import { registerPersistentSubmissions } from './record-persistent-submissions';
import { registerRecordQueryCases } from './record-query-cases';
import { registerRuntimeCases } from './record-runtime-cases';
import { registerScopeAdminCases } from './record-scope-administration';
import { registerScopeCases } from './record-scope-cases';
import { registerWorkerPlanCases } from './record-worker-plans';

type WebsocketError = {
  name: string;
  message: string;
  code?: string;
  data?: Record<string, unknown>;
  requestId?: string;
  status?: number;
  type?: string;
};

type WebsocketResponse<T> = { error: WebsocketError } | { data: T };

const test = ava.serial;
const splitRecovery = process.env.QA_SPLIT_JOB_RECOVERY === '1';
if (splitRecovery) checkJobRecoveryEnvironment('sync');

const WS_TIMEOUT_MS = 5_000;

function makeCanaryDateVersion(date: Date, build = '015') {
  return `${date.getUTCFullYear()}.${date.getUTCMonth() + 1}.${date.getUTCDate()}-canary.${build}`;
}

function unwrapResponse<T>(t: ExecutionContext, res: WebsocketResponse<T>): T {
  if ('data' in res) {
    return res.data;
  }

  t.log(res);
  throw new Error(`Websocket error: ${res.error.name}: ${res.error.message}`);
}

function getErrorResponse<T>(
  t: ExecutionContext,
  res: WebsocketResponse<T>
): WebsocketError {
  if ('error' in res) return res.error;

  t.log(res);
  throw new Error(`Expected websocket error response, got data instead`);
}

function stableError(error: WebsocketError, spaceId: string) {
  return {
    ...error,
    message: error.message.replaceAll(spaceId, '<space>'),
    data: error.data
      ? Object.fromEntries(
          Object.entries(error.data).map(([key, value]) => [
            key,
            value === spaceId ? '<space>' : value,
          ])
        )
      : undefined,
    requestId: error.requestId ? '<request>' : undefined,
  };
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout (${timeoutMs}ms): ${label}`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createClient(
  url: string,
  cookie?: string,
  auth?: Record<string, unknown>
): SocketIOClient {
  return io(url, {
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    ...(cookie ? { extraHeaders: { cookie } } : {}),
    ...(auth ? { auth } : {}),
  });
}

function waitForConnect(socket: SocketIOClient) {
  if (socket.connected) {
    return Promise.resolve();
  }
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    }),
    WS_TIMEOUT_MS,
    'socket connect'
  );
}

function waitForDisconnect(socket: SocketIOClient) {
  if (socket.disconnected) {
    return Promise.resolve();
  }
  return withTimeout(
    new Promise<void>(resolve => {
      socket.once('disconnect', () => resolve());
    }),
    WS_TIMEOUT_MS,
    'socket disconnect'
  );
}

function emitWithAck<T>(socket: SocketIOClient, event: string, data: unknown) {
  return withTimeout(
    new Promise<WebsocketResponse<T>>(resolve => {
      socket.emit(event, data, (res: WebsocketResponse<T>) => resolve(res));
    }),
    WS_TIMEOUT_MS,
    `ack ${event}`
  );
}

function realtimeRequest<Op extends RealtimeRequestName>(
  client: SocketIOClient,
  op: Op,
  input: unknown
) {
  return emitWithAck<RealtimeRequestOutputOf<Op>>(client, 'realtime:request', {
    op,
    input,
    clientVersion: '0.27.5',
  });
}

function waitForEvent<T>(
  socket: SocketIOClient,
  event: string,
  accept: (payload: T) => boolean = () => true
) {
  return withTimeout(
    new Promise<T>(resolve => {
      const listener = (payload: T) => {
        if (!accept(payload)) return;
        socket.off(event, listener);
        resolve(payload);
      };
      socket.on(event, listener);
    }),
    WS_TIMEOUT_MS,
    `event ${event}`
  );
}

function expectNoEvent(
  socket: SocketIOClient,
  event: string,
  durationMs = 200
) {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout;
      const onEvent = () => {
        clearTimeout(timer);
        socket.off(event, onEvent);
        reject(new Error(`Unexpected event received: ${event}`));
      };

      timer = setTimeout(() => {
        socket.off(event, onEvent);
        resolve();
      }, durationMs);

      socket.on(event, onEvent);
    }),
    WS_TIMEOUT_MS,
    `expect no event ${event}`
  );
}

async function login(app: TestingApp) {
  const { user, cookieHeader } = await loginWithCookie(app);
  const nativeRes = await app
    .POST('/api/auth/sign-in')
    .set('x-affine-client-kind', 'native')
    .send({ email: user.email, password: user.password })
    .expect(200);
  const tokenRes = await app
    .POST('/api/auth/session/exchange')
    .set('x-affine-client-kind', 'native')
    .send({
      code: nativeRes.body.exchangeCode,
      installationId: '00000000-0000-4000-8000-000000000005',
      platform: 'electron',
    })
    .expect(201);

  return { user, cookieHeader, token: tokenRes.body.accessToken as string };
}

async function loginWithCookie(app: TestingApp) {
  const user = await app.createUser();
  const cookieRes = await app
    .POST('/api/auth/sign-in')
    .set('x-affine-version', '0.26.7')
    .send({ email: user.email, password: user.password })
    .expect(200);

  const cookies = cookieRes.get('Set-Cookie') ?? [];
  const cookieHeader = cookies.map(c => c.split(';')[0]).join('; ');
  return { user, cookieHeader };
}

function createYjsUpdateBase64() {
  const doc = new Doc();
  doc.getMap('m').set('k', 'v');
  const update = encodeStateAsUpdate(doc);
  return Buffer.from(update).toString('base64');
}

async function createSnapshot(
  db: PrismaClient,
  input: {
    workspaceId: string;
    docId: string;
    userId: string;
    blob?: Buffer;
    state?: Buffer;
    updatedAt?: Date;
  }
) {
  await db.snapshot.create({
    data: {
      id: input.docId,
      workspaceId: input.workspaceId,
      blob: input.blob ?? Buffer.from([0, 0]),
      state: input.state ?? Buffer.from([0]),
      createdAt: input.updatedAt ?? new Date(),
      updatedAt: input.updatedAt ?? new Date(),
      createdBy: input.userId,
      updatedBy: input.userId,
    },
  });
}

async function ensureSyncActiveUsersTable(db: PrismaClient) {
  await db.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS sync_active_users_minutely (
      minute_ts TIMESTAMPTZ(3) NOT NULL PRIMARY KEY,
      active_users INTEGER NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT NOW()
    )
  `);
}

async function latestActiveUsers(db: PrismaClient) {
  const rows = await db.$queryRaw<{ activeUsers: number }[]>`
    SELECT active_users::integer AS "activeUsers"
    FROM sync_active_users_minutely
    ORDER BY minute_ts DESC
    LIMIT 1
  `;

  if (!rows[0]) {
    return null;
  }

  return Number(rows[0].activeUsers);
}

async function waitForActiveUsers(db: PrismaClient, expected: number) {
  const deadline = Date.now() + WS_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const current = await latestActiveUsers(db);
    if (current === expected) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  throw new Error(`Timed out waiting active users=${expected}`);
}

let app: TestingApp;
let url: string;

test.before(async () => {
  app = await createTestingApp();
  // These cases drive workers explicitly. A wall-clock tick during setup
  // would otherwise consume records while the test is still preparing them.
  if (globalThis.env.isWorker) {
    const registry = app.get(SchedulerRegistry);
    for (const name of [
      'extensions.jobs.drain',
      'extensions.delivery.drain',
      'extensions.retention.sweep',
    ]) {
      await registry.getCronJob(name).stop();
    }
  }
  url = app.url();
});

test.beforeEach(async () => {
  await app.initTestingDB();
  await app.get(BackendRuntimeProvider).activateWorkspaceLifecycleV1();
});

test.after.always(async () => {
  await app.close();
});

test('should reject websocket legacy session token auth', async t => {
  const { cookieHeader } = await login(app);
  const sessionCookie = cookieHeader
    .split('; ')
    .find(cookie => cookie.startsWith('affine_session='));
  const token = sessionCookie?.split('=')[1];
  t.truthy(token);

  const socket = createClient(url, undefined, { token });

  try {
    await t.throwsAsync(() => waitForConnect(socket));
  } finally {
    socket.disconnect();
  }
});

test('should connect websocket with jwt auth', async t => {
  const { token } = await login(app);
  const socket = createClient(url, undefined, { token, tokenType: 'jwt' });

  try {
    await waitForConnect(socket);
    t.true(socket.connected);
  } finally {
    socket.disconnect();
  }
});

test('should reject websocket jwt auth after session deletion', async t => {
  const { token } = await login(app);

  await app
    .POST('/api/auth/sign-out')
    .set('Authorization', `Bearer ${token}`)
    .expect(200);

  const socket = createClient(url, undefined, { token, tokenType: 'jwt' });

  try {
    await t.throwsAsync(() => waitForConnect(socket));
  } finally {
    socket.disconnect();
  }
});

test('invitation readers recheck migration and permissions, even when the cache goes away', async t => {
  const cache = app.get(Cache);
  const links = app.get(WorkspaceInvitationLinks);
  const models = app.get(Models);
  const rt = app.get(BackendRuntimeProvider);
  const owner = await loginWithCookie(app);
  const member = await loginWithCookie(app);
  const a = createClient(url, owner.cookieHeader);
  const seed = async () => {
    const { id: workspaceId } = await models.workspace.create(owner.user.id);
    const inviteId = 'race-' + workspaceId;
    await cache.set(
      'workspace:inviteLink:' + workspaceId,
      { inviteId },
      { ttl: 100000 }
    );
    await cache.set(
      'workspace:inviteLinkId:' + inviteId,
      { workspaceId, inviterUserId: owner.user.id },
      { ttl: 100000 }
    );
    return { workspaceId, inviteId };
  };
  const pauseCache = () => {
    const reading = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const read = cache.expiring.bind(cache);
    const stub = Sinon.stub(cache, 'expiring').callsFake(read);
    stub.onFirstCall().callsFake(async key => {
      reading.resolve();
      await resume.promise;
      return read(key);
    });
    return {
      reading: reading.promise,
      release() {
        resume.resolve();
        stub.restore();
      },
    };
  };
  try {
    await waitForConnect(a);
    for (const mode of ['current', 'resolve']) {
      const { workspaceId, inviteId } = await seed();
      const gate = pauseCache();
      const first =
        mode === 'current'
          ? links.current(workspaceId)
          : links.resolve(inviteId);
      try {
        await gate.reading;
        t.is((await links.current(workspaceId))?.inviteId, inviteId);
        t.false(await cache.has('workspace:inviteLink:' + workspaceId));
        t.false(await cache.has('workspace:inviteLinkId:' + inviteId));
      } finally {
        gate.release();
      }
      t.is((await first)?.inviteId, inviteId, mode);
      const outage = Sinon.stub(cache, 'expiring').rejects(
        new Error('cache disconnected')
      );
      try {
        t.true(await links.disable(owner.user.id, workspaceId));
        t.is(await rt.getWorkspaceInviteLink(workspaceId), null);
        t.true(outage.notCalled);
      } finally {
        outage.restore();
      }
    }
    for (const op of [
      'workspace.invitation.status',
      'workspace.invite-link.get',
    ] as const) {
      const { workspaceId } = await seed();
      await models.workspaceUser.set(
        workspaceId,
        member.user.id,
        WorkspaceRole.Collaborator,
        { status: WorkspaceMemberStatus.Accepted }
      );
      const gate = pauseCache();
      const pending = realtimeRequest(a, op, { workspaceId });
      try {
        await gate.reading;
        await models.workspaceUser.setOwner(workspaceId, member.user.id);
      } finally {
        gate.release();
      }
      t.is(getErrorResponse(t, await pending).name, 'SPACE_ACCESS_DENIED');
    }
  } finally {
    a.disconnect();
  }
});

test('invitation migration honors the earlier deadline and never revives a revoked pair', async t => {
  const cache = app.get(Cache);
  const links = app.get(WorkspaceInvitationLinks);
  const models = app.get(Models);
  const owner = await loginWithCookie(app);
  const visitor = await loginWithCookie(app);
  const { id: workspaceId } = await models.workspace.create(owner.user.id);
  const inviteId = 'old-fixture-' + workspaceId;
  const key = 'workspace:inviteLink:' + workspaceId;
  const reverse = 'workspace:inviteLinkId:' + inviteId;
  const invalid = {
    workspaceId: workspaceId + '-wrong',
    inviterUserId: owner.user.id,
  };
  const source = { workspaceId, inviterUserId: owner.user.id };
  const seed = async () => {
    t.true(await cache.set(key, { inviteId }, { ttl: 120000 }));
    t.true(await cache.set(reverse, source, { ttl: 60000 }));
  };
  const clients = [owner, visitor].map(p => createClient(url, p.cookieHeader));
  const [a, b] = clients;
  const status = (client: SocketIOClient) =>
    realtimeRequest(client, 'workspace.invitation.status', { workspaceId });
  try {
    await Promise.all(clients.map(waitForConnect));
    await seed();
    t.truthy(getErrorResponse(t, await status(b)));
    t.is(
      await app.get(BackendRuntimeProvider).getWorkspaceInviteLink(workspaceId),
      null
    );
    await cache.set(reverse, invalid, { ttl: 60000 });
    t.is(unwrapResponse(t, await status(a)).expiresAt, null);
    await cache.set(reverse, source);
    t.is(await links.current(workspaceId), null);
    await seed();
    const deadline = (await cache.expiring(reverse))!.expiresAt;
    t.false(await cache.deleteMatching(reverse, invalid));
    const failedCleanup = Sinon.stub(cache, 'deleteMatching').resolves(false);
    try {
      const [old, publicStatus] = await Promise.all([
        links.resolve(inviteId),
        status(a),
      ]);
      t.is(old?.inviteId, inviteId);
      t.is(old?.workspaceId, workspaceId);
      t.true(Math.abs((old?.expiresAtMs ?? 0) - deadline) <= 2);
      t.deepEqual(unwrapResponse(t, publicStatus), {
        workspaceId,
        accountId: owner.user.id,
        expiresAt: old!.expiresAtMs,
      });
      t.true(await links.disable(owner.user.id, workspaceId));
      t.true(await cache.has(key));
      t.true(await cache.has(reverse));
      t.is(await links.resolve(inviteId), null);
      t.is(unwrapResponse(t, await status(a)).expiresAt, null);
    } finally {
      failedCleanup.restore();
    }
    t.is(await links.resolve(inviteId), null);
    t.false(await cache.has(key));
    t.false(await cache.has(reverse));

    // An unrecognized or expired pair cannot be adopted even by the data migration.
    const { id: fresh } = await models.workspace.create(owner.user.id);
    for (const delta of [-1000, 31 * 86400000]) {
      const migrating = app.get(BackendRuntimeProvider).executeDomainCommandV1({
        command: 'adopt_invitation_link',
        workspaceId: fresh,
        inviteId,
        inviterUserId: owner.user.id,
        expiresAt: Date.now() + delta,
      });
      if (delta > 0) await t.throwsAsync(migrating);
      else await migrating;
      t.is(await links.current(fresh), null);
    }
  } finally {
    clients.forEach(socket => socket.disconnect());
  }
});

test('invitation reviews guard renewal, copy, expiry, revocation and connection changes', async t => {
  const models = app.get(Models);
  const db = app.get(PrismaClient);
  const rt = app.get(BackendRuntimeProvider);
  const [owner, admin, member, visitor] = await Promise.all(
    Array.from({ length: 4 }, () => loginWithCookie(app))
  );
  const { id: workspaceId } = await models.workspace.create(owner.user.id);
  const name = 'آزمایش لینک';
  await db.workspace.update({ where: { id: workspaceId }, data: { name } });
  const set = (userId: string, role: WorkspaceRole) =>
    models.workspaceUser.set(workspaceId, userId, role, {
      status: WorkspaceMemberStatus.Accepted,
    });
  await set(admin.user.id, WorkspaceRole.Admin);
  await set(member.user.id, WorkspaceRole.Collaborator);
  const clients = [owner, admin, member, visitor, owner].map(p =>
    createClient(url, p.cookieHeader)
  );
  const [a, b, c, d, other] = clients;
  const status = (client: SocketIOClient) =>
    realtimeRequest(client, 'workspace.invitation.status', { workspaceId });
  const get = async () =>
    unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.invite-link.get', { workspaceId })
    ).inviteLink;
  const prepare = (
    client: SocketIOClient,
    action: string,
    days: number | null = null
  ) =>
    realtimeRequest(client, 'workspace.invitation.review', {
      workspaceId,
      action,
      days,
    });
  const review = async (
    client: SocketIOClient,
    action: InvitationAction,
    days: InvitationDays | null = null
  ) => {
    const val = unwrapResponse(t, await prepare(client, action, days)).review;
    t.is(val?.action, action);
    t.is(val?.days, days);
    t.is(val?.workspaceName, name);
    t.false('url' in val!);
    t.false('inviteId' in val!);
    return val!;
  };
  const submit = (client: SocketIOClient, review: InvitationReview) =>
    realtimeRequest(client, 'workspace.invitation.apply', { review });
  const apply = async (client: SocketIOClient, review: InvitationReview) =>
    unwrapResponse(t, await submit(client, review));
  try {
    await Promise.all(clients.map(client => waitForConnect(client)));
    const empty = { workspaceId, accountId: owner.user.id, expiresAt: null };
    t.deepEqual(unwrapResponse(t, await status(a)), empty);
    for (const client of [b, c, d]) {
      t.truthy(getErrorResponse(t, await status(client)));
      t.truthy(getErrorResponse(t, await prepare(client, 'generate', 1)));
    }
    t.truthy(getErrorResponse(t, await prepare(a, 'renew', 2)));
    t.truthy(getErrorResponse(t, await prepare(a, 'generate')));
    t.truthy(getErrorResponse(t, await prepare(a, 'copy', 7)));
    for (const action of ['copy', 'renew', 'revoke']) {
      t.is(
        unwrapResponse(
          t,
          await prepare(a, action, action === 'renew' ? 1 : null)
        ).review,
        null
      );
    }
    const first = await review(a, 'generate', 1);
    t.is(first.expiresAt, null);
    t.is(await get(), null);
    t.true((await apply(other, first)).stale);
    t.is(getErrorResponse(t, await submit(b, first)).name, 'BAD_REQUEST');
    t.true(
      (await apply(a, { ...first, reviewedAt: first.reviewedAt - 121000 }))
        .stale
    );
    const before = Date.now();
    const competing = await review(other, 'generate', 30);
    const created = await apply(a, first);
    t.false(created.stale);
    t.false('url' in created);
    t.false('inviteId' in created);
    const initial = (await get())!;
    const original = initial.link.split('/').at(-1)!;
    const expiresAt = Date.parse(initial.expireTime);
    t.true(
      expiresAt >= before + 86400000 && expiresAt <= Date.now() + 86400000
    );
    t.deepEqual(unwrapResponse(t, await status(a)), { ...empty, expiresAt });
    t.true((await apply(a, first)).stale);
    t.true((await apply(other, competing)).stale);
    const elevated = await review(a, 'revoke');
    await models.workspaceUser.setOwner(workspaceId, admin.user.id);
    t.truthy(getErrorResponse(t, await submit(a, elevated)));
    const copy = await review(b, 'copy');
    t.deepEqual(await apply(b, copy), {
      accountId: admin.user.id,
      workspaceId,
      expiresAt,
      action: 'copy',
      url: initial.link,
      stale: false,
    });
    t.false(JSON.stringify(copy).includes(original));
    await models.workspaceUser.setOwner(workspaceId, owner.user.id);
    t.true((await apply(a, elevated)).stale);
    const resuming = await review(a, 'copy');
    const renew = await review(other, 'renew', 7);
    const revoke = await review(a, 'revoke');
    t.false((await apply(other, renew)).stale);
    t.true((await apply(a, resuming)).stale);
    t.true((await apply(a, revoke)).stale);
    const current = (await get())!;
    t.not(current.link, initial.link);
    t.true(Date.parse(current.expireTime) > expiresAt);
    t.is(await rt.getWorkspaceInviteLinkById(original), null);
    const freshId = current.link.split('/').at(-1)!;
    t.is(
      (await rt.getWorkspaceInviteLinkById(freshId))?.workspaceId,
      workspaceId
    );
    await t.throwsAsync(
      rt.reserveWorkspaceReviewSeatV1({
        workspaceId,
        targetUserId: visitor.user.id,
        inviterUserId: owner.user.id,
        inviteLinkId: original,
      })
    );
    t.is(await models.workspaceUser.get(workspaceId, visitor.user.id), null);
    t.false((await apply(a, await review(a, 'revoke'))).stale);
    t.is(await rt.getWorkspaceInviteLinkById(freshId), null);
    t.deepEqual(unwrapResponse(t, await status(a)), empty);
    t.true((await apply(a, first)).stale);
    const generate = await review(a, 'generate', 3);
    await db.workspace.update({
      where: { id: workspaceId },
      data: { name: 'Different workspace name' },
    });
    t.true((await apply(a, generate)).stale);
    await db.workspace.update({
      where: { id: workspaceId },
      data: { name: 'https://example.invalid' },
    });
    t.truthy(getErrorResponse(t, await prepare(a, 'generate', 7)));
    await db.workspace.update({ where: { id: workspaceId }, data: { name } });
    const one = await review(a, 'generate', 1);
    const two = await review(other, 'generate', 30);
    const simultaneous = await Promise.all([apply(a, one), apply(other, two)]);
    t.is(simultaneous.filter(row => row.stale).length, 1);
    const late = await review(a, 'copy');
    await db.$executeRaw`UPDATE runtime_states SET expires_at=now()-interval '1 second' WHERE payload->>'workspaceId'=${workspaceId} AND purpose IN ('workspace_invite_link:id','workspace_invite_link:workspace')`;
    t.true((await apply(a, late)).stale);
    t.is(await get(), null);
    t.deepEqual(unwrapResponse(t, await status(a)), empty);
  } finally {
    for (const socket of clients) socket.disconnect();
  }
});

test('document grants show inherited rights and refuse changed people, permissions and replays', async t => {
  const models = app.get(Models);
  const db = app.get(PrismaClient);
  const [owner, manager, reader, stranger] = await Promise.all(
    Array.from({ length: 4 }, () => loginWithCookie(app))
  );
  const { id: workspaceId } = await models.workspace.create(owner.user.id);
  const docId = 'grant-review';
  const base = { workspaceId, docId };
  const targetUserId = reader.user.id;
  for (const person of [manager, reader]) {
    await models.workspaceUser.set(
      workspaceId,
      person.user.id,
      WorkspaceRole.Collaborator,
      { status: WorkspaceMemberStatus.Accepted }
    );
  }
  await createSnapshot(db, { ...base, userId: owner.user.id });
  await models.docUser.setOwner(workspaceId, docId, owner.user.id);
  await models.doc.setDefaultRole(workspaceId, docId, DocRole.None);
  const setManager = (role: DocRole) =>
    models.docUser.set(workspaceId, docId, manager.user.id, role);
  await setManager(DocRole.Manager);
  const [a, b, c, d] = [owner, manager, reader, stranger].map(person =>
    createClient(url, person.cookieHeader)
  );
  const list = (client: SocketIOClient, limit = 25, after?: string) =>
    realtimeRequest(client, 'doc.access.list', { ...base, limit, after });
  const get = async (client: SocketIOClient) =>
    unwrapResponse(t, await list(client));
  const prepare = (
    client: SocketIOClient,
    action: DirectGrantChange['action'],
    role: DirectGrantChange['role'],
    user = targetUserId
  ) =>
    realtimeRequest(client, 'doc.grant.review', {
      ...base,
      change: { targetUserId: user, action, role },
    });
  const review = async (
    client: SocketIOClient,
    action: DirectGrantChange['action'],
    role: DirectGrantChange['role']
  ) => {
    const { review } = unwrapResponse(t, await prepare(client, action, role));
    t.is(review?.target.id, targetUserId);
    t.is(review?.action, action);
    t.is(review?.role, role);
    return review!;
  };
  const apply = (client: SocketIOClient, review: DocumentGrantReview) =>
    realtimeRequest(client, 'doc.grant.apply', { review });
  try {
    await Promise.all([a, b, c, d].map(client => waitForConnect(client)));
    t.truthy(getErrorResponse(t, await list(c)));
    t.truthy(getErrorResponse(t, await list(d)));
    t.truthy(getErrorResponse(t, await list(a, 51)));
    t.truthy(
      getErrorResponse(t, await prepare(a, 'grant', 'reader', stranger.user.id))
    );
    t.is(
      getErrorResponse(t, await prepare(a, 'change', 'reader', owner.user.id))
        .name,
      'DOC_ACTION_DENIED'
    );
    t.truthy(
      getErrorResponse(
        t,
        await realtimeRequest(a, 'doc.grant.review', {
          ...base,
          change: { targetUserId, action: 'grant', role: 'owner' },
        })
      )
    );
    const page = await get(a);
    t.is(page.items.length, 2);
    t.is(page.defaults.note, 'none');
    t.is(page.defaults.workspace, 'manager');
    t.is(page.defaults.public.role, 'none');
    t.is(
      page.items.find(row => row.id === owner.user.id)?.effective.role,
      'owner'
    );
    t.false(JSON.stringify(page).includes('"email"'));
    const one = unwrapResponse(t, await list(b, 1));
    t.is(one.items.length, 1);
    t.is(one.nextAfter, one.items[0].id);
    const two = unwrapResponse(t, await list(b, 1, one.nextAfter!));
    t.deepEqual([...one.items, ...two.items], page.items);
    t.is(two.nextAfter, null);
    t.is(unwrapResponse(t, await prepare(a, 'change', 'editor')).review, null);
    const first = await review(b, 'grant', 'reader');
    t.is(first.target.direct, null);
    t.is(first.proposed.role, 'reader');
    t.true(first.proposed.allowed.includes('Doc.Read'));
    t.false(first.proposed.allowed.includes('Doc.Update'));
    t.is(getErrorResponse(t, await apply(a, first)).name, 'BAD_REQUEST');
    await db.user.update({
      where: { id: targetUserId },
      data: { name: 'شخص تازه' },
    });
    t.true(unwrapResponse(t, await apply(b, first)).stale);
    const second = await review(b, 'grant', 'reader');
    t.is(second.target.name, 'شخص تازه');
    await setManager(DocRole.Reader);
    t.is(getErrorResponse(t, await apply(b, second)).name, 'DOC_ACTION_DENIED');
    await setManager(DocRole.Manager);
    t.true(unwrapResponse(t, await apply(b, second)).stale);
    const fresh = await review(b, 'grant', 'reader');
    t.true(
      unwrapResponse(
        t,
        await apply(b, { ...fresh, reviewedAt: fresh.reviewedAt - 121000 })
      ).stale
    );
    unwrapResponse(
      t,
      await emitWithAck(a, 'realtime:subscribe', {
        topic: 'doc.grants.changed',
        input: base,
        clientVersion: '0.27.5',
      })
    );
    const seen = waitForEvent<{ topic: string; event: unknown }>(
      a,
      'realtime:event',
      event => event.topic === 'doc.grants.changed'
    );
    t.false(unwrapResponse(t, await apply(b, fresh)).stale);
    t.deepEqual((await seen).event, {
      changed: true,
      reason: 'grants-changed',
    });
    t.true(unwrapResponse(t, await apply(b, fresh)).stale);
    const asReader = await get(c);
    t.is(
      asReader.items.find(row => row.id === targetUserId)?.effective.role,
      'reader'
    );
    t.is(
      getErrorResponse(t, await prepare(c, 'change', 'editor')).name,
      'DOC_ACTION_DENIED'
    );
    t.is(unwrapResponse(t, await prepare(a, 'grant', 'editor')).review, null);
    const old = await review(a, 'change', 'editor');
    const chosen = await review(b, 'change', 'commenter');
    t.true(chosen.proposed.allowed.includes('Doc.Comments.Create'));
    t.false(unwrapResponse(t, await apply(b, chosen)).stale);
    t.true(unwrapResponse(t, await apply(a, old)).stale);
    t.is(
      (await get(a)).items.find(row => row.id === targetUserId)?.direct,
      'commenter'
    );
    const revoke = await review(a, 'revoke', null);
    t.is(revoke.proposed.role, 'none');
    await models.doc.setDefaultRole(workspaceId, docId, DocRole.Manager);
    t.true(unwrapResponse(t, await apply(a, revoke)).stale);
    const expanded = await review(a, 'revoke', null);
    t.is(expanded.target.effective.role, 'commenter');
    t.is(expanded.proposed.role, 'manager');
    t.true(expanded.proposed.allowed.includes('Doc.Users.Manage'));
    t.false(unwrapResponse(t, await apply(a, expanded)).stale);
    const inherited = (await get(c)).items.find(row => row.id === targetUserId);
    t.is(inherited?.direct, null);
    t.deepEqual(inherited?.effective, expanded.proposed);
    await models.doc.setDefaultRole(workspaceId, docId, DocRole.None);
    t.truthy(getErrorResponse(t, await list(c)));
    t.false((await get(a)).items.some(row => row.id === targetUserId));
    // Existing direct recipients can be outside the workspace. Their identity
    // and current status must be reviewed again after any account change.
    const guest = stranger.user.id;
    await models.docUser.set(workspaceId, docId, guest, DocRole.Reader);
    const outside = unwrapResponse(
      t,
      await prepare(a, 'change', 'editor', guest)
    ).review!;
    t.false(outside.target.member);
    t.true(outside.target.available);
    t.is(outside.target.effective.role, 'reader');
    t.is(outside.proposed.role, 'editor');
    t.false(unwrapResponse(t, await apply(a, outside)).stale);
    const revokeGuest = unwrapResponse(
      t,
      await prepare(a, 'revoke', null, guest)
    ).review!;
    await db.user.update({ where: { id: guest }, data: { disabled: true } });
    t.true(unwrapResponse(t, await apply(a, revokeGuest)).stale);
    t.is(
      getErrorResponse(t, await prepare(a, 'change', 'reader', guest)).name,
      'DOC_ACTION_DENIED'
    );
    const dormant = unwrapResponse(
      t,
      await prepare(a, 'revoke', null, guest)
    ).review!;
    t.false(dormant.target.available);
    t.false(dormant.target.member);
    t.is(dormant.target.direct, 'editor');
    t.deepEqual(dormant.target.effective, { role: 'none', allowed: [] });
    t.deepEqual(dormant.proposed, dormant.target.effective);
    t.deepEqual(dormant.ifReactivated, dormant.proposed);
    t.is(outside.ifReactivated, null);
    t.false(unwrapResponse(t, await apply(a, dormant)).stale);
    t.false((await get(a)).items.some(row => row.id === guest));

    await models.docUser.set(workspaceId, docId, targetUserId, DocRole.Reader);
    await models.doc.setDefaultRole(workspaceId, docId, DocRole.Manager);
    await db.user.update({
      where: { id: targetUserId },
      data: { disabled: true },
    });
    const inactiveMember = await review(a, 'revoke', null);
    t.true(inactiveMember.target.member);
    t.false(inactiveMember.target.available);
    t.is(inactiveMember.target.effective.role, 'none');
    t.is(inactiveMember.ifReactivated?.role, 'manager');
    await db.user.update({
      where: { id: targetUserId },
      data: { disabled: false },
    });
    t.true(unwrapResponse(t, await apply(a, inactiveMember)).stale);
    unwrapResponse(
      t,
      await emitWithAck(a, 'space:join-batch', {
        spaces: [{ spaceType: 'workspace', spaceId: workspaceId }],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      })
    );
    unwrapResponse(
      t,
      await emitWithAck(a, 'space:doc-lifecycle', {
        spaceType: 'workspace',
        spaceId: workspaceId,
        docId,
        lifecycle: 'trash',
      })
    );
    // A revoke cannot be used to increase access to a trashed note.
    t.is(unwrapResponse(t, await prepare(a, 'revoke', null)).review, null);
    t.is(unwrapResponse(t, await prepare(a, 'change', 'editor')).review, null);
    await models.doc.setDefaultRole(workspaceId, docId, DocRole.None);
    t.false(
      unwrapResponse(t, await apply(a, await review(a, 'revoke', null))).stale
    );
  } finally {
    for (const client of [a, b, c, d]) client.disconnect();
  }
});

test('a reviewed public link binds the actor, note, permission generation and previous mode', async t => {
  const models = app.get(Models);
  const db = app.get(PrismaClient);
  const owner = await loginWithCookie(app);
  const member = await loginWithCookie(app);
  const stranger = await loginWithCookie(app);
  const { id: workspaceId } = await models.workspace.create(owner.user.id);
  const docId = 'public-a';
  await models.workspaceUser.set(
    workspaceId,
    member.user.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  for (const id of [docId, 'public-b', 'private']) {
    await createSnapshot(db, { workspaceId, docId: id, userId: owner.user.id });
    await models.doc.setDefaultRole(workspaceId, id, DocRole.None);
  }
  const grant = (role: DocRole) =>
    models.docUser.set(workspaceId, docId, member.user.id, role);
  await grant(DocRole.Reader);
  const [a, b, c] = [owner, member, stranger].map(person =>
    createClient(url, person.cookieHeader)
  );
  const request = (
    client: SocketIOClient,
    action: PublicLinkAction,
    id = docId
  ) =>
    realtimeRequest(client, 'doc.public-link.review', {
      workspaceId,
      docId: id,
      action,
    });
  const review = async (
    client: SocketIOClient,
    action: PublicLinkAction,
    id = docId
  ) => {
    const data = unwrapResponse(t, await request(client, action, id));
    t.is(data.sharedTitle, null);
    t.is(data.review?.action, action);
    t.is(data.review?.docId, id);
    return data.review!;
  };
  const apply = (client: SocketIOClient, review: PublicLinkReview) =>
    realtimeRequest(client, 'doc.public-link.apply', { review });
  const list = (client: SocketIOClient, limit = 1, after?: string) =>
    realtimeRequest(client, 'doc.public-links.list', {
      workspaceId,
      limit,
      after,
    });
  const get = (client: SocketIOClient, id = docId) =>
    realtimeRequest(client, 'doc.public-link.get', { workspaceId, docId: id });
  try {
    await Promise.all([a, b, c].map(client => waitForConnect(client)));
    t.deepEqual(unwrapResponse(t, await list(a)).items, []);
    t.is(unwrapResponse(t, await get(b)).mode, null);
    t.truthy(getErrorResponse(t, await get(b, 'private')));
    t.truthy(getErrorResponse(t, await list(c)));
    t.truthy(getErrorResponse(t, await get(c)));
    t.truthy(getErrorResponse(t, await list(a, 51)));
    t.truthy(getErrorResponse(t, await get(a, workspaceId)));
    t.is(
      getErrorResponse(t, await request(b, 'publish_page')).name,
      'DOC_ACTION_DENIED'
    );
    t.is(unwrapResponse(t, await request(a, 'copy')).review, null);
    const first = await review(a, 'publish_page');
    t.is(first.currentMode, null);
    t.is(first.connectionId, a.id ?? '');
    const another = createClient(url, owner.cookieHeader);
    try {
      await waitForConnect(another);
      t.true(unwrapResponse(t, await apply(another, first)).stale);
    } finally {
      another.disconnect();
    }
    t.is(getErrorResponse(t, await apply(b, first)).name, 'BAD_REQUEST');
    t.true(
      unwrapResponse(
        t,
        await apply(a, { ...first, reviewedAt: first.reviewedAt - 121000 })
      ).stale
    );
    t.true(
      unwrapResponse(
        t,
        await apply(a, { ...first, reviewedAt: first.reviewedAt + 60000 })
      ).stale
    );
    await grant(DocRole.Manager);
    t.true(unwrapResponse(t, await apply(a, first)).stale);
    const manager = await review(b, 'publish_page');
    await grant(DocRole.Reader);
    t.is(
      getErrorResponse(t, await apply(b, manager)).name,
      'DOC_ACTION_DENIED'
    );
    await grant(DocRole.Manager);
    t.true(unwrapResponse(t, await apply(b, manager)).stale);
    const fresh = await review(b, 'publish_page');
    const concurrent = await Promise.all([apply(b, fresh), apply(b, fresh)]);
    t.is(
      concurrent.filter(response => unwrapResponse(t, response).stale).length,
      1
    );
    t.is(unwrapResponse(t, await get(a)).mode, 0);
    t.is(unwrapResponse(t, await request(a, 'publish_edgeless')).review, null);
    t.is(unwrapResponse(t, await request(a, 'change_page')).review, null);
    await grant(DocRole.Reader);
    t.is(
      getErrorResponse(t, await request(b, 'revoke')).name,
      'DOC_ACTION_DENIED'
    );
    const copy = await review(b, 'copy');
    t.is(copy.currentMode, 0);
    t.is(getErrorResponse(t, await apply(b, copy)).name, 'BAD_REQUEST');
    t.false(
      unwrapResponse(
        t,
        await apply(a, await review(a, 'publish_edgeless', 'public-b'))
      ).stale
    );
    t.deepEqual(unwrapResponse(t, await list(a)), {
      accountId: owner.user.id,
      workspaceId,
      items: [{ docId, mode: 0 }],
      nextAfter: docId,
    });
    t.deepEqual(unwrapResponse(t, await list(a, 1, docId)), {
      accountId: owner.user.id,
      workspaceId,
      items: [{ docId: 'public-b', mode: 1 }],
    });
    const revoke = await review(a, 'revoke');
    const change = await review(a, 'change_edgeless');
    t.false(unwrapResponse(t, await apply(a, change)).stale);
    t.is(unwrapResponse(t, await get(a)).mode, 1);
    t.true(unwrapResponse(t, await apply(a, revoke)).stale);
    t.false(
      unwrapResponse(t, await apply(a, await review(a, 'change_page'))).stale
    );
    t.true(unwrapResponse(t, await apply(a, change)).stale);
    const current = await review(a, 'change_edgeless');
    await db.$executeRaw`UPDATE snapshots SET updated_at=updated_at+interval '1 second' WHERE workspace_id=${workspaceId} AND guid=${docId}`;
    t.true(unwrapResponse(t, await apply(a, current)).stale);
    await models.workspace.update(workspaceId, { enableSharing: false });
    t.truthy(getErrorResponse(t, await request(b, 'copy')));
    t.truthy(getErrorResponse(t, await request(a, 'change_edgeless')));
    t.false(unwrapResponse(t, await apply(a, await review(a, 'revoke'))).stale);
    t.is(unwrapResponse(t, await get(a)).mode, null);
    t.truthy(getErrorResponse(t, await request(a, 'publish_edgeless')));
    t.is(unwrapResponse(t, await get(a, 'public-b')).mode, 1);
  } finally {
    a.disconnect();
    b.disconnect();
    c.disconnect();
  }
});

test('a reviewed Trash deletion checks the current actor, grant, entry and revision', async t => {
  const models = app.get(Models);
  const owner = await loginWithCookie(app);
  const member = await loginWithCookie(app);
  const other = await loginWithCookie(app);
  const workspace = await models.workspace.create(owner.user.id);
  const workspaceId = workspace.id;
  const docId = 'review-a-trashed-note';
  await models.workspaceUser.set(
    workspaceId,
    member.user.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  await models.doc.setDefaultRole(workspaceId, docId, DocRole.None);
  await models.docUser.set(workspaceId, docId, member.user.id, DocRole.Reader);
  await createSnapshot(app.get(PrismaClient), {
    workspaceId,
    docId,
    userId: owner.user.id,
    blob: Buffer.from(encodeStateAsUpdate(new Doc())),
    state: Buffer.from(encodeStateVector(new Doc())),
  });
  const a = createClient(url, owner.cookieHeader);
  const b = createClient(url, member.cookieHeader);
  const c = createClient(url, other.cookieHeader);
  const request = (client: SocketIOClient) =>
    emitWithAck<{ review: TrashReview | null }>(client, 'realtime:request', {
      op: 'doc.trash.review',
      input: { workspaceId, docId },
      clientVersion: '0.27.5',
    });
  const lifecycle = (client: SocketIOClient, operation: string | TrashReview) =>
    emitWithAck<{ timestamp: number; stale?: true; deletedDocIds?: string[] }>(
      client,
      'space:doc-lifecycle',
      {
        spaceType: 'workspace',
        spaceId: workspaceId,
        docId,
        lifecycle: operation,
      }
    );
  try {
    await Promise.all([a, b, c].map(client => waitForConnect(client)));
    for (const client of [a, b]) {
      unwrapResponse(
        t,
        await emitWithAck(client, 'space:join-batch', {
          spaces: [{ spaceType: 'workspace', spaceId: workspaceId }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        })
      );
    }
    t.is(unwrapResponse(t, await request(a)).review, null);
    const trash = unwrapResponse(t, await lifecycle(a, 'trash'));
    t.is(getErrorResponse(t, await request(b)).name, 'DOC_ACTION_DENIED');
    t.truthy(getErrorResponse(t, await request(c)));
    const first = unwrapResponse(t, await request(a)).review!;
    t.is(first.trashedAt, trash.timestamp);
    t.is(first.docId, docId);
    t.is(first.accountId, owner.user.id);
    t.is(getErrorResponse(t, await lifecycle(b, first)).name, 'BAD_REQUEST');
    unwrapResponse(t, await lifecycle(a, 'restore'));
    t.true(unwrapResponse(t, await lifecycle(a, first)).stale);
    unwrapResponse(t, await lifecycle(a, 'trash'));
    t.true(unwrapResponse(t, await lifecycle(a, first)).stale);
    await models.docUser.set(
      workspaceId,
      docId,
      member.user.id,
      DocRole.Manager
    );
    const second = unwrapResponse(t, await request(b)).review!;
    t.is(second.accountId, member.user.id);
    await models.docUser.set(
      workspaceId,
      docId,
      member.user.id,
      DocRole.Reader
    );
    t.is(
      getErrorResponse(t, await lifecycle(b, second)).name,
      'DOC_ACTION_DENIED'
    );
    t.true(await models.doc.exists(workspaceId, docId));
    await models.docUser.set(
      workspaceId,
      docId,
      member.user.id,
      DocRole.Manager
    );
    const current = unwrapResponse(t, await request(b)).review!;
    t.deepEqual(unwrapResponse(t, await lifecycle(b, current)).deletedDocIds, [
      docId,
    ]);
    t.true(unwrapResponse(t, await lifecycle(b, current)).stale);
    t.false(await models.doc.exists(workspaceId, docId));
  } finally {
    a.disconnect();
    b.disconnect();
    c.disconnect();
  }
});

test('reviewing the shared Trash list and deleting the record are consistent across clients', async t => {
  const db = app.get(PrismaClient);
  await db.$executeRaw`DELETE FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle_activation' AND scope='global'`;
  const models = app.get(Models);
  const { user, cookieHeader } = await loginWithCookie(app);
  const { id: workspaceId } = await models.workspace.create(user.id);
  const docId = 'review-shared-list';
  const date = Date.now();
  const root = new Doc({ guid: workspaceId });
  const pages = new YArray<YMap<unknown>>();
  root.getMap('meta').set('pages', pages);
  for (const id of ['other', docId]) {
    const page = new YMap<unknown>();
    page.set('id', id);
    page.set('title', 'نوشته ' + id);
    page.set('trash', true);
    page.set('trashDate', date);
    pages.push([page]);
    await createSnapshot(db, { workspaceId, docId: id, userId: user.id });
  }
  await createSnapshot(db, {
    workspaceId,
    docId: workspaceId,
    userId: user.id,
    blob: Buffer.from(encodeStateAsUpdate(root)),
    state: Buffer.from(encodeStateVector(root)),
  });
  const a = createClient(url, cookieHeader);
  const b = createClient(url, cookieHeader);
  const base = { spaceType: 'workspace', spaceId: workspaceId };
  const doc = { ...base, docId: workspaceId };
  const review = async () => {
    const data = unwrapResponse(
      t,
      await emitWithAck<{
        review: TrashReview | null;
        sharedTitle: string | null;
      }>(a, 'realtime:request', {
        op: 'doc.trash.review',
        input: { workspaceId, docId },
        clientVersion: '0.27.5',
      })
    );
    t.is(data.sharedTitle, data.review ? 'نوشته ' + docId : null);
    return data.review;
  };
  const remove = async (lifecycle: TrashReview) =>
    unwrapResponse(
      t,
      await emitWithAck<{ deletedDocIds?: string[]; stale?: true }>(
        a,
        'space:doc-lifecycle',
        { ...base, docId, lifecycle }
      )
    );
  const change = async (edit: () => void) => {
    const before = encodeStateVector(root);
    root.transact(edit);
    unwrapResponse(
      t,
      await emitWithAck(b, 'space:push-doc-update', {
        ...doc,
        intent: 'update',
        update: Buffer.from(encodeStateAsUpdate(root, before)).toString(
          'base64'
        ),
      })
    );
  };
  try {
    await Promise.all([a, b].map(client => waitForConnect(client)));
    for (const peer of [a, b])
      unwrapResponse(
        t,
        await emitWithAck(peer, 'space:join-batch', {
          spaces: [base, doc],
          protocolVersion: 1,
          clientVersion: '0.27.5',
        })
      );
    const first = (await review())!;
    t.is(first.trashedAt, date);
    t.truthy(first.rootUpdatedAt);
    await change(() => pages.get(1).set('trash', false));
    t.is(await review(), null);
    t.true((await remove(first)).stale);
    t.true(await models.doc.exists(workspaceId, docId));
    await change(() => {
      pages.get(0).set('title', 'Unrelated edit');
      pages.get(1).set('trash', true);
      pages.get(1).set('trashDate', date + 20);
    });
    t.true((await remove(first)).stale);
    const latest = (await review())!;
    const pushed = waitForEvent<{ docId: string }>(
      b,
      'space:broadcast-doc-updates',
      event => event.docId === workspaceId
    );
    t.deepEqual((await remove(latest)).deletedDocIds, [docId]);
    await pushed;
    const after = unwrapResponse(
      t,
      await emitWithAck<{ missing: string }>(b, 'space:load-doc', doc)
    );
    const result = new Doc();
    applyUpdate(result, Buffer.from(after.missing, 'base64'));
    t.deepEqual(result.getMap('meta').toJSON().pages, [
      {
        id: 'other',
        title: 'Unrelated edit',
        trash: true,
        trashDate: date,
      },
    ]);
    t.false(await models.doc.exists(workspaceId, docId));
    t.true(await models.doc.exists(workspaceId, 'other'));
    t.true((await remove(latest)).stale);
  } finally {
    a.disconnect();
    b.disconnect();
  }
});

test('push requires an authorized document subscription', async t => {
  const { user, cookieHeader } = await loginWithCookie(app);
  const spaceId = user.id;
  const update = createYjsUpdateBase64();

  const sender = createClient(url, cookieHeader);
  const receiver = createClient(url, cookieHeader);

  try {
    await Promise.all([waitForConnect(sender), waitForConnect(receiver)]);

    const batch = {
      spaces: [{ spaceType: 'userspace', spaceId }],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    };
    for (const socket of [sender, receiver]) {
      unwrapResponse(t, await emitWithAck(socket, 'space:join-batch', batch));
    }

    const noUpdate = expectNoEvent(receiver, 'space:broadcast-doc-updates');
    const error = getErrorResponse(
      t,
      await emitWithAck(sender, 'space:push-doc-update', {
        spaceType: 'userspace',
        spaceId,
        docId: 'doc-2',
        intent: 'update',
        update,
      })
    );
    t.snapshot(stableError(error, spaceId));
    await noUpdate;
  } finally {
    sender.disconnect();
    receiver.disconnect();
  }
});

test('canary date clientVersion should use sync-027 in canary namespace', async t => {
  const prevNamespace = env.NAMESPACE;
  // @ts-expect-error test
  env.NAMESPACE = 'dev';

  try {
    const { user, cookieHeader } = await login(app);
    const spaceId = user.id;
    const update = createYjsUpdateBase64();

    const sender = createClient(url, cookieHeader);
    const receiver = createClient(url, cookieHeader);

    try {
      await Promise.all([waitForConnect(sender), waitForConnect(receiver)]);

      const canaryVersion = makeCanaryDateVersion(new Date(), '015');
      const receiverJoin = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          receiver,
          'space:join-batch',
          {
            spaces: [
              { spaceType: 'userspace', spaceId },
              { spaceType: 'userspace', spaceId, docId: 'doc-canary' },
            ],
            protocolVersion: 2,
            clientVersion: canaryVersion,
          }
        )
      );
      t.true(receiverJoin.success);

      const senderJoin = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          sender,
          'space:join-batch',
          {
            spaces: [
              { spaceType: 'userspace', spaceId },
              { spaceType: 'userspace', spaceId, docId: 'doc-canary' },
            ],
            protocolVersion: 2,
            clientVersion: canaryVersion,
          }
        )
      );
      t.true(senderJoin.success);

      const onUpdates = waitForEvent<{
        spaceType: string;
        spaceId: string;
        docId: string;
        updates: string[];
      }>(receiver, 'space:broadcast-doc-updates');

      const pushRes = await emitWithAck<{ accepted: true; timestamp?: number }>(
        sender,
        'space:push-doc-update',
        {
          spaceType: 'userspace',
          spaceId,
          docId: 'doc-canary',
          intent: 'update',
          update,
        }
      );
      unwrapResponse(t, pushRes);

      const message = await onUpdates;
      t.is(message.spaceType, 'userspace');
      t.is(message.spaceId, spaceId);
      t.is(message.docId, 'doc-canary');
      t.deepEqual(message.updates, [update]);
    } finally {
      sender.disconnect();
      receiver.disconnect();
    }
  } finally {
    // @ts-expect-error test
    env.NAMESPACE = prevNamespace;
  }
});

test('old canary date clientVersion should be rejected and disconnected in canary namespace', async t => {
  const prevNamespace = env.NAMESPACE;
  // @ts-expect-error test
  env.NAMESPACE = 'dev';

  try {
    const { user, cookieHeader } = await login(app);
    const spaceId = user.id;

    const socket = createClient(url, cookieHeader);
    try {
      await waitForConnect(socket);

      const old = new Date(
        Date.now() -
          (CANARY_CLIENT_VERSION_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1000
      );

      const res = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          {
            spaces: [{ spaceType: 'userspace', spaceId }],
            protocolVersion: 2,
            clientVersion: makeCanaryDateVersion(old, '015'),
          }
        )
      );
      t.false(res.success);

      await waitForDisconnect(socket);
    } finally {
      socket.disconnect();
    }
  } finally {
    // @ts-expect-error test
    env.NAMESPACE = prevNamespace;
  }
});

test('canary date clientVersion should be rejected outside canary namespace', async t => {
  const prevNamespace = env.NAMESPACE;
  // @ts-expect-error test
  env.NAMESPACE = 'production';

  try {
    const { user, cookieHeader } = await login(app);
    const spaceId = user.id;

    const socket = createClient(url, cookieHeader);
    try {
      await waitForConnect(socket);

      const res = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          {
            spaces: [{ spaceType: 'userspace', spaceId }],
            protocolVersion: 2,
            clientVersion: makeCanaryDateVersion(new Date(), '15'),
          }
        )
      );
      t.false(res.success);

      await waitForDisconnect(socket);
    } finally {
      socket.disconnect();
    }
  } finally {
    // @ts-expect-error test
    env.NAMESPACE = prevNamespace;
  }
});

test('space:join-batch should validate entries before joining', async t => {
  const { user, cookieHeader } = await login(app);
  const socket = createClient(url, cookieHeader);
  const spaceId = user.id;

  try {
    await waitForConnect(socket);

    const invalidBatches = [
      {
        label: 'empty',
        payload: { spaces: [], clientVersion: '0.27.5' },
      },
      {
        label: 'missing client version',
        payload: { spaces: [{ spaceType: 'userspace', spaceId }] },
      },
      {
        label: 'cross workspace',
        payload: {
          spaces: [
            { spaceType: 'userspace', spaceId },
            { spaceType: 'userspace', spaceId: `${spaceId}-other` },
          ],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        },
      },
      {
        label: 'duplicate',
        payload: {
          spaces: [
            { spaceType: 'userspace', spaceId, docId: 'doc-1' },
            { spaceType: 'userspace', spaceId, docId: 'doc-1' },
          ],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        },
      },
      {
        label: 'invalid entry',
        payload: {
          spaces: [{ spaceType: 'invalid', spaceId }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        },
      },
      {
        label: 'over limit',
        payload: {
          spaces: Array.from({ length: 101 }, (_, index) => ({
            spaceType: 'userspace',
            spaceId,
            docId: `doc-${index}`,
          })),
          protocolVersion: 2,
          clientVersion: '0.27.5',
        },
      },
    ];

    for (const { label, payload } of invalidBatches) {
      const error = getErrorResponse(
        t,
        await emitWithAck(socket, 'space:join-batch', payload)
      );
      t.is(error.name, 'BAD_REQUEST', label);
    }
  } finally {
    socket.disconnect();
  }
});

test('space:join rejects legacy clients with UNSUPPORTED_CLIENT_VERSION and disconnects', async t => {
  const { user, cookieHeader } = await login(app);

  for (const [label, payload, expectedVersion] of [
    [
      '0.27.4 desktop client',
      {
        spaceType: 'userspace',
        spaceId: user.id,
        clientVersion: '0.27.4',
      },
      '0.27.4',
    ],
    [
      'missing clientVersion',
      {
        spaceType: 'userspace',
        spaceId: user.id,
      },
      'unset_or_invalid',
    ],
  ] as const) {
    const socket = createClient(url, cookieHeader);
    try {
      await waitForConnect(socket);
      const error = getErrorResponse(
        t,
        await emitWithAck(socket, 'space:join', payload)
      );
      t.is(error.name, 'UNSUPPORTED_CLIENT_VERSION', label);
      t.deepEqual(
        error.data,
        {
          clientVersion: expectedVersion,
          requiredVersion: '>=0.27.5-0',
        },
        label
      );
      await waitForDisconnect(socket);
    } finally {
      socket.disconnect();
    }
  }
});

test('space:join-batch rejects old clients and accepts the current web build', async t => {
  const { user, cookieHeader } = await login(app);
  const webPackage = JSON.parse(
    readFileSync(
      resolve(process.cwd(), '../../frontend/apps/web/package.json'),
      'utf8'
    )
  );

  for (const [clientVersion, accepted] of [
    ['0.27.4', false],
    [webPackage.version, true],
  ] as const) {
    const socket = createClient(url, cookieHeader);
    try {
      await waitForConnect(socket);
      const result = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          {
            spaces: [{ spaceType: 'userspace', spaceId: user.id }],
            protocolVersion: 2,
            clientVersion,
          }
        )
      );
      t.is(result.success, accepted, clientVersion);
      if (!accepted) await waitForDisconnect(socket);
    } finally {
      socket.disconnect();
    }
  }
});

test('space:join-batch joins rooms and initializes workspace documents', async t => {
  const models = app.get(Models);
  const { user: owner, cookieHeader: ownerCookieHeader } = await login(app);
  const { cookieHeader: deniedCookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);

  const ownerSocket = createClient(url, ownerCookieHeader);
  const receiverSocket = createClient(url, ownerCookieHeader);
  const deniedSocket = createClient(url, deniedCookieHeader);

  try {
    await Promise.all([
      waitForConnect(ownerSocket),
      waitForConnect(receiverSocket),
      waitForConnect(deniedSocket),
    ]);

    const batch = {
      spaces: [
        { spaceType: 'workspace', spaceId: workspace.id },
        { spaceType: 'workspace', spaceId: workspace.id, docId: 'doc-a' },
        { spaceType: 'workspace', spaceId: workspace.id, docId: 'doc-b' },
        {
          spaceType: 'workspace',
          spaceId: workspace.id,
          docId: `db$${workspace.id}$docProperties`,
        },
      ],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    };

    const db = app.get(PrismaClient);
    const runtime = app.get(BackendRuntimeProvider);
    await db.$executeRaw`DELETE FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle_activation' AND scope='global'`;
    const inactive = getErrorResponse(
      t,
      await emitWithAck(ownerSocket, 'space:join-batch', batch)
    );
    t.is(inactive.name, 'WORKSPACE_SYNC_UNAVAILABLE');
    t.is(inactive.status, 503);
    const [checkpoint] = await db.$queryRaw<
      { count: bigint }[]
    >`SELECT count(*) AS count FROM storage_reconciliation_checkpoints WHERE kind IN ('workspace_doc_lifecycle_activation','workspace_doc_lifecycle') AND (scope='global' OR scope=${workspace.id})`;
    t.is(Number(checkpoint.count), 0);
    t.is(await db.update.count({ where: { workspaceId: workspace.id } }), 0);
    t.is(
      await db.workspaceDoc.count({ where: { workspaceId: workspace.id } }),
      0
    );
    const legacy = unwrapResponse(
      t,
      await emitWithAck<{ success: boolean }>(ownerSocket, 'space:join-batch', {
        ...batch,
        protocolVersion: 1,
      })
    );
    t.true(legacy.success);
    t.true(await runtime.activateWorkspaceLifecycleV1());
    t.false(await runtime.activateWorkspaceLifecycleV1());

    for (const socket of [ownerSocket, receiverSocket]) {
      const result = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          batch
        )
      );
      t.true(result.success);
    }

    const awarenessOnlyResult = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        ownerSocket,
        'space:join-batch',
        {
          spaces: [
            {
              spaceType: 'workspace',
              spaceId: workspace.id,
              docId: 'doc-c',
            },
          ],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(awarenessOnlyResult.success);

    const timestamps = unwrapResponse(
      t,
      await emitWithAck<Record<string, number>>(
        ownerSocket,
        'space:load-doc-timestamps',
        {
          spaceType: 'workspace',
          spaceId: workspace.id,
        }
      )
    );
    t.deepEqual(timestamps, {});

    const deniedError = getErrorResponse(
      t,
      await emitWithAck(deniedSocket, 'space:join-batch', batch)
    );
    t.is(deniedError.name, 'SPACE_ACCESS_DENIED');

    const deniedSyncRoomError = getErrorResponse(
      t,
      await emitWithAck(deniedSocket, 'space:load-doc-timestamps', {
        spaceType: 'workspace',
        spaceId: workspace.id,
      })
    );
    t.is(deniedSyncRoomError.name, 'NOT_IN_SPACE');

    const deniedAwarenessRoomError = getErrorResponse(
      t,
      await emitWithAck(deniedSocket, 'space:load-awarenesses', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: 'doc-a',
      })
    );
    t.is(deniedAwarenessRoomError.name, 'NOT_IN_SPACE');

    const receivedA = waitForEvent<{
      spaceType: string;
      spaceId: string;
      docId: string;
      awarenessUpdate: string;
    }>(receiverSocket, 'space:broadcast-awareness-update');
    const noDeniedEvent = expectNoEvent(
      deniedSocket,
      'space:broadcast-awareness-update'
    );

    ownerSocket.emit('space:update-awareness', {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId: 'doc-a',
      awarenessUpdate: 'AQID',
    });
    const messageA = await receivedA;

    const receivedB = waitForEvent<{
      spaceType: string;
      spaceId: string;
      docId: string;
      awarenessUpdate: string;
    }>(receiverSocket, 'space:broadcast-awareness-update');
    ownerSocket.emit('space:update-awareness', {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId: 'doc-b',
      awarenessUpdate: 'BAUG',
    });
    const messageB = await receivedB;

    t.deepEqual(
      new Set([messageA.docId, messageB.docId]),
      new Set(['doc-a', 'doc-b'])
    );
    await noDeniedEvent;
    unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:join-batch', {
        spaces: [
          {
            spaceType: 'workspace',
            spaceId: workspace.id,
            docId: workspace.id,
          },
        ],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      })
    );
    const root = addDocToRootDoc(Buffer.from([0, 0]), 'doc-a');
    unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: workspace.id,
        intent: 'update',
        update: Buffer.from(root).toString('base64'),
      })
    );
    for (const docId of [
      'doc-a',
      'doc-a',
      `db$${workspace.id}$docProperties`,
    ]) {
      await app.get(PrismaClient).$executeRaw`
        UPDATE workspace_sync_permission_generations
        SET generation = generation + 1
        WHERE workspace_id = ${workspace.id}
      `;
      unwrapResponse(
        t,
        await emitWithAck(ownerSocket, 'space:join-batch', batch)
      );
      unwrapResponse(
        t,
        await emitWithAck(ownerSocket, 'space:push-doc-update', {
          spaceType: 'workspace',
          spaceId: workspace.id,
          docId,
          intent: docId === 'doc-a' ? 'create' : 'update',
          update: createYjsUpdateBase64(),
        })
      );
    }
    t.true(await models.doc.exists(workspace.id, 'doc-a'));
  } finally {
    ownerSocket.disconnect();
    receiverSocket.disconnect();
    deniedSocket.disconnect();
  }
});

test('batch doc entries require Doc.Read atomically', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner } = await login(app);
  const { user: collaborator, cookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'batch-private-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
  });

  const socket = createClient(url, cookieHeader);
  try {
    await waitForConnect(socket);

    const error = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:join-batch', {
        spaces: [
          { spaceType: 'workspace', spaceId: workspace.id },
          {
            spaceType: 'workspace',
            spaceId: workspace.id,
            docId: `space:${docId}`,
          },
        ],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      })
    );
    t.true(error.message.includes('Doc.Read'));

    const timestampsError = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:load-doc-timestamps', {
        spaceType: 'workspace',
        spaceId: workspace.id,
      })
    );
    t.is(timestampsError.name, 'NOT_IN_SPACE');
  } finally {
    socket.disconnect();
  }
});

test('batch sync routes active updates and only broadcasts invalidation to control room', async t => {
  const { user, cookieHeader } = await login(app);
  const spaceId = user.id;
  const sender = createClient(url, cookieHeader);
  const receiver = createClient(url, cookieHeader);
  const passive = createClient(url, cookieHeader);

  try {
    await Promise.all([
      waitForConnect(sender),
      waitForConnect(receiver),
      waitForConnect(passive),
    ]);

    const activeBatch = {
      spaces: [
        { spaceType: 'userspace', spaceId },
        { spaceType: 'userspace', spaceId, docId: 'some-doc' },
      ],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    };
    for (const socket of [sender, receiver]) {
      const result = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          activeBatch
        )
      );
      t.true(result.success);
    }
    const passiveJoin = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        passive,
        'space:join-batch',
        {
          spaces: [{ spaceType: 'userspace', spaceId }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(passiveJoin.success);

    const receivedUpdate = waitForEvent<{
      docId: string;
      updates: string[];
    }>(receiver, 'space:broadcast-doc-updates');
    const receivedInvalidation = waitForEvent<{
      spaceType: string;
      spaceId: string;
      timestamp: number;
      docId?: string;
      updates?: string[];
    }>(receiver, 'space:broadcast-doc-invalidation');
    const noPassiveUpdate = expectNoEvent(
      passive,
      'space:broadcast-doc-updates'
    );

    unwrapResponse(
      t,
      await emitWithAck(sender, 'space:push-doc-update', {
        spaceType: 'userspace',
        spaceId,
        docId: 'some-doc',
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );

    const [update, invalidation] = await Promise.all([
      receivedUpdate,
      receivedInvalidation,
    ]);
    t.is(update.docId, 'some-doc');
    t.deepEqual(Object.keys(invalidation).sort(), [
      'spaceId',
      'spaceType',
      'timestamp',
    ]);
    await noPassiveUpdate;

    const leave = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        receiver,
        'space:leave-batch',
        {
          spaceType: 'userspace',
          spaceId,
          docIds: ['some-doc'],
        }
      )
    );
    t.true(leave.success);

    const noLeftUpdate = expectNoEvent(receiver, 'space:broadcast-doc-updates');
    const receivedAfterLeave = waitForEvent(
      receiver,
      'space:broadcast-doc-invalidation'
    );
    unwrapResponse(
      t,
      await emitWithAck(sender, 'space:push-doc-update', {
        spaceType: 'userspace',
        spaceId,
        docId: 'some-doc',
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    await Promise.all([noLeftUpdate, receivedAfterLeave]);
  } finally {
    sender.disconnect();
    receiver.disconnect();
    passive.disconnect();
  }
});

test('partial roots accept edits and ordinary creation uses persisted identity', async t => {
  const db = app.get(PrismaClient);
  // Create these legacy fixtures before the background sweep can migrate them.
  await db.$executeRaw`DELETE FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle_activation' AND scope='global'`;
  const { user, cookieHeader } = await login(app);
  const workspace = await app.get(Models).workspace.create(user.id);
  const root = new Doc();
  const pages = new YArray<{ id: string }>();
  root.getMap('meta').set('pages', pages);
  const vector = encodeStateVector(root);
  pages.push([{ id: 'missing-prefix-doc' }]);
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId: workspace.id,
    userId: user.id,
    blob: Buffer.from(encodeStateAsUpdate(root, vector)),
  });
  const legacyCases: {
    workspaceId: string;
    docId: string;
    duplicateId: string;
  }[] = [];
  for (let shape = 0; shape < 4; shape++) {
    const legacyWorkspace = await app.get(Models).workspace.create(user.id);
    const legacyRoot = new Doc();
    const docId = `legacy-shape-${shape}`;
    const duplicateId = `duplicate-${shape}`;
    const entry = (id: string, shared: boolean) =>
      shared
        ? new YMap<unknown>([
            ['id', id],
            ['trash', true],
          ])
        : { id, trash: true };
    if (shape === 0)
      legacyRoot
        .getMap('meta')
        .set('pages', [
          entry(docId, false),
          entry(duplicateId, false),
          entry(duplicateId, false),
        ]);
    else {
      const legacyPages = new YArray();
      legacyRoot.getMap('meta').set('pages', legacyPages);
      legacyPages.push([
        entry(docId, shape >= 2),
        entry(duplicateId, shape >= 2),
        entry(duplicateId, shape === 2),
      ]);
    }
    await createSnapshot(db, {
      workspaceId: legacyWorkspace.id,
      docId: legacyWorkspace.id,
      userId: user.id,
      blob: Buffer.from(encodeStateAsUpdate(legacyRoot)),
    });
    legacyCases.push({ workspaceId: legacyWorkspace.id, docId, duplicateId });
    legacyRoot.destroy();
  }
  const runtime = app.get(BackendRuntimeProvider);
  const models = app.get(Models);
  const { user: collaborator, cookieHeader: collaboratorCookie } =
    await login(app);
  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    {
      status: WorkspaceMemberStatus.Accepted,
    }
  );
  const existingReaderDoc = 'legacy-existing-reader-doc';
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId: existingReaderDoc,
    userId: user.id,
  });
  await models.doc.setDefaultRole(
    workspace.id,
    existingReaderDoc,
    DocRole.None
  );
  await models.docUser.set(
    workspace.id,
    existingReaderDoc,
    collaborator.id,
    DocRole.Reader
  );
  await runtime.ensureWorkspaceLifecycleV1(workspace.id);
  const [checkpoint] = await db.$queryRaw<
    { count: bigint }[]
  >`SELECT count(*) AS count FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle' AND scope=${workspace.id}`;
  t.is(Number(checkpoint.count), 0);
  const legacySocket = createClient(url, collaboratorCookie);
  const legacyDocId = 'legacy-new-default-manager-doc';
  const legacyBatch = {
    spaces: [
      { spaceType: 'workspace', spaceId: workspace.id },
      { spaceType: 'workspace', spaceId: workspace.id, docId: legacyDocId },
      {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: existingReaderDoc,
      },
    ],
    protocolVersion: 1,
    clientVersion: '0.27.5',
  };
  const socket = createClient(url, cookieHeader);
  try {
    await waitForConnect(socket);
    await waitForConnect(legacySocket);
    unwrapResponse(
      t,
      await emitWithAck(legacySocket, 'space:join-batch', legacyBatch)
    );
    const missing = getErrorResponse(
      t,
      await emitWithAck(legacySocket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: legacyDocId,
      })
    );
    t.is(missing.name, 'DOC_NOT_FOUND');
    const legacyPush = {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId: legacyDocId,
      intent: 'create',
      update: Buffer.from([0, 0]).toString('base64'),
    };
    const legacyCreated = unwrapResponse(
      t,
      await emitWithAck<{ created: boolean }>(
        legacySocket,
        'space:push-doc-update',
        legacyPush
      )
    );
    t.true(legacyCreated.created);
    const beforeDenied = await db.update.count({
      where: { workspaceId: workspace.id, id: existingReaderDoc },
    });
    const deniedCreate = getErrorResponse(
      t,
      await emitWithAck(legacySocket, 'space:push-doc-update', {
        ...legacyPush,
        docId: existingReaderDoc,
      })
    );
    t.is(deniedCreate.name, 'ACCESS_DENIED');
    t.is(
      await db.update.count({
        where: { workspaceId: workspace.id, id: existingReaderDoc },
      }),
      beforeDenied
    );
    for (const lifecycle of ['trash', 'restore']) {
      const denied = getErrorResponse(
        t,
        await emitWithAck(legacySocket, 'space:doc-lifecycle', {
          spaceType: 'workspace',
          spaceId: workspace.id,
          docId: legacyDocId,
          lifecycle,
        })
      );
      t.is(denied.name, 'WORKSPACE_SYNC_UNAVAILABLE');
    }
    t.is(
      await db.workspaceDoc.count({
        where: { workspaceId: workspace.id, docId: legacyDocId },
      }),
      0
    );
    t.true(await runtime.activateWorkspaceLifecycleV1());
    const crossed = getErrorResponse(
      t,
      await emitWithAck(legacySocket, 'space:push-doc-update', legacyPush)
    );
    t.is(crossed.name, 'BAD_REQUEST');
    const rejoin = getErrorResponse(
      t,
      await emitWithAck(legacySocket, 'space:join-batch', legacyBatch)
    );
    t.is(rejoin.name, 'WORKSPACE_SYNC_UNAVAILABLE');
    legacySocket.disconnect();
    const joined = unwrapResponse(
      t,
      await emitWithAck<{ protocolVersion: number }>(
        socket,
        'space:join-batch',
        {
          spaces: [
            { spaceType: 'workspace', spaceId: workspace.id },
            {
              spaceType: 'workspace',
              spaceId: workspace.id,
              docId: workspace.id,
            },
          ],
          clientVersion: '0.27.5',
          protocolVersion: 2,
        }
      )
    );
    t.is(joined.protocolVersion, 2);
    const independent = new Doc();
    independent.getMap('meta').set('name', 'saved while partial');
    unwrapResponse(
      t,
      await emitWithAck(socket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: workspace.id,
        intent: 'update',
        update: Buffer.from(encodeStateAsUpdate(independent)).toString(
          'base64'
        ),
      })
    );
    const loaded = unwrapResponse(
      t,
      await emitWithAck<{ missing: string }>(socket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: workspace.id,
      })
    );
    const projected = new Doc();
    applyUpdate(projected, Buffer.from(loaded.missing, 'base64'));
    t.is(projected.getMap('meta').get('name'), 'saved while partial');

    const docId = 'new-without-root-entry';
    const push = {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId,
      intent: 'create',
      update: Buffer.from([0, 0]).toString('base64'),
    };
    const created = unwrapResponse(
      t,
      await emitWithAck<{ created: boolean }>(
        socket,
        'space:push-doc-update',
        push
      )
    );
    t.true(created.created);
    const retried = unwrapResponse(
      t,
      await emitWithAck<{ created: boolean }>(
        socket,
        'space:push-doc-update',
        push
      )
    );
    t.false(retried.created);
    const state = unwrapResponse(
      t,
      await emitWithAck<{
        docs: { docId: string }[];
        clocks: Record<string, number>;
      }>(socket, 'space:load-workspace-state', {
        spaceType: 'workspace',
        spaceId: workspace.id,
      })
    );
    t.true(state.docs.some(doc => doc.docId === docId));
    t.true(workspace.id in state.clocks);
    const deleted = unwrapResponse(
      t,
      await emitWithAck<{ timestamp: number; rootUpdate?: string }>(
        socket,
        'space:doc-lifecycle',
        {
          spaceType: 'workspace',
          spaceId: workspace.id,
          docId,
          lifecycle: 'delete',
        }
      )
    );
    t.true(deleted.timestamp > 0);
    t.is(deleted.rootUpdate, undefined);
    const rejected = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:push-doc-update', push)
    );
    t.is(rejected.name, 'NOT_FOUND');
    for (const legacy of legacyCases) {
      await app
        .get(BackendRuntimeProvider)
        .ensureWorkspaceLifecycleV1(legacy.workspaceId);
      const state = await app
        .get(BackendRuntimeProvider)
        .getWorkspaceStateV1(legacy.workspaceId, user.id);
      t.true(
        state.docs.some(
          doc => doc.docId === legacy.docId && doc.lifecycle === 'trashed'
        )
      );
      t.false(state.docs.some(doc => doc.docId === legacy.duplicateId));
      t.is(
        await db.docGrant.count({
          where: { workspaceId: legacy.workspaceId, docId: legacy.docId },
        }),
        0
      );
    }
  } finally {
    legacySocket.disconnect();
    socket.disconnect();
    root.destroy();
  }
});

test('permission revocation removes an active document subscription', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner, cookieHeader: ownerCookie } = await login(app);
  const { user: collaborator, cookieHeader: collaboratorCookie } =
    await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'revoked-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  await models.docUser.set(
    workspace.id,
    docId,
    collaborator.id,
    DocRole.Editor
  );
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
    blob: Buffer.from(encodeStateAsUpdate(new Doc())),
    state: Buffer.from(encodeStateVector(new Doc())),
  });

  const ownerSocket = createClient(url, ownerCookie);
  const otherOwnerSocket = createClient(url, ownerCookie);
  const collaboratorSocket = createClient(url, collaboratorCookie);
  try {
    await Promise.all([
      waitForConnect(ownerSocket),
      waitForConnect(otherOwnerSocket),
      waitForConnect(collaboratorSocket),
    ]);

    const join = {
      spaces: [
        { spaceType: 'workspace', spaceId: workspace.id },
        { spaceType: 'workspace', spaceId: workspace.id, docId },
      ],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    };
    const ownerJoin = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        ownerSocket,
        'space:join-batch',
        join
      )
    );
    t.true(ownerJoin.success);
    unwrapResponse(
      t,
      await emitWithAck(otherOwnerSocket, 'space:join-batch', join)
    );

    const runtime = app.get(BackendRuntimeProvider);
    const loadGeneration = runtime.getSyncPermissionGenerationV1.bind(runtime);
    let generationReads = 0;
    const generationStub = Sinon.stub(
      runtime,
      'getSyncPermissionGenerationV1'
    ).callsFake(async workspaceId => {
      generationReads += 1;
      const generation = await loadGeneration(workspaceId);
      if (generationReads === 2) {
        await db.docGrant.deleteMany({
          where: {
            workspaceId: workspace.id,
            docId,
            principalType: 'user',
            principalId: collaborator.id,
          },
        });
      }
      return generation;
    });
    let racedJoinResponse: WebsocketResponse<unknown>;
    try {
      racedJoinResponse = await emitWithAck(
        collaboratorSocket,
        'space:join-batch',
        join
      );
    } finally {
      generationStub.restore();
    }
    const racedJoin = getErrorResponse(t, racedJoinResponse);
    t.snapshot(stableError(racedJoin, workspace.id));

    await models.docUser.set(
      workspace.id,
      docId,
      collaborator.id,
      DocRole.Editor
    );
    const collaboratorJoin = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        collaboratorSocket,
        'space:join-batch',
        join
      )
    );
    t.true(collaboratorJoin.success);

    const updatedWorkspace = await models.workspace.get(workspace.id);
    if (!updatedWorkspace) {
      throw new Error('Workspace disappeared during permission test');
    }
    await app.get(EventBus).emitAsync('workspace.updated', updatedWorkspace);
    const policyChangeLoad = unwrapResponse(
      t,
      await emitWithAck(collaboratorSocket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
      })
    );
    t.truthy(policyChangeLoad);
    unwrapResponse(
      t,
      await emitWithAck(collaboratorSocket, 'space:join-batch', join)
    );

    const permissionService = app.get(PermissionService);
    const batchPermissions =
      permissionService.batchDocPermissions.bind(permissionService);
    const inventoryPermissions = Sinon.spy(
      permissionService,
      'batchDocPermissions'
    );
    try {
      for (let i = 0; i < 100; i++) {
        await app.get(EventBus).emitAsync('backendRuntime.invalidation', {
          version: 1,
          kind: 'workspaceInventoryChanged',
          workspaceId: workspace.id,
          docId: `new-document-${i}`,
        });
      }
      t.is(inventoryPermissions.callCount, 0);
    } finally {
      inventoryPermissions.restore();
    }
    const unrelatedDocId = 'unrelated-doc';
    await createSnapshot(db, {
      workspaceId: workspace.id,
      docId: unrelatedDocId,
      userId: owner.id,
      blob: Buffer.from(encodeStateAsUpdate(new Doc())),
      state: Buffer.from(encodeStateVector(new Doc())),
    });
    unwrapResponse(
      t,
      await emitWithAck(otherOwnerSocket, 'space:join-batch', {
        ...join,
        spaces: [
          {
            spaceType: 'workspace',
            spaceId: workspace.id,
            docId: unrelatedDocId,
          },
        ],
      })
    );
    const changed = { workspaceId: workspace.id, docId };
    for (const burstSize of [1, 20]) {
      await models.docUser.set(
        workspace.id,
        docId,
        collaborator.id,
        DocRole.Editor
      );
      unwrapResponse(
        t,
        await emitWithAck(collaboratorSocket, 'space:join-batch', join)
      );
      const captured = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const resume = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      let reads = 0;
      let ownerReads = 0;
      const permissionStub = Sinon.stub(
        permissionService,
        'batchDocPermissions'
      ).callsFake(async input => {
        const result = await batchPermissions(input);
        if (input.userId === owner.id) {
          ownerReads += 1;
          t.deepEqual(
            input.docs.map(doc => doc.docId),
            [docId]
          );
        }
        if (input.userId === collaborator.id) {
          const index = reads++;
          captured[index].resolve();
          await resume[index].promise;
        }
        return result;
      });
      const oldRevalidation = app
        .get(EventBus)
        .emitAsync('backendRuntime.invalidation', {
          version: 1,
          kind: 'workspaceInventoryChanged',
          ...changed,
        });
      await captured[0].promise;
      const unrelatedUpdate = waitForEvent<{ docId: string }>(
        otherOwnerSocket,
        'space:broadcast-doc-updates',
        message => message.docId === unrelatedDocId
      );
      await app.get(EventBus).emitAsync('doc.updates.pushed', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: unrelatedDocId,
        updates: [Buffer.from(createYjsUpdateBase64(), 'base64')],
        timestamp: Date.now(),
      });
      t.is((await unrelatedUpdate).docId, unrelatedDocId);
      await db.docGrant.deleteMany({
        where: {
          workspaceId: workspace.id,
          docId,
          principalType: 'user',
          principalId: collaborator.id,
        },
      });
      const newRevalidation = Promise.all(
        Array.from({ length: burstSize }, () =>
          app.get(EventBus).emitAsync('backendRuntime.invalidation', {
            version: 1,
            kind: 'workspaceInventoryChanged',
            ...changed,
          })
        )
      );
      const noEarlyUpdate = expectNoEvent(
        ownerSocket,
        'space:broadcast-doc-updates'
      );
      const invalidation = waitForEvent<{ inventoryChanged?: boolean }>(
        ownerSocket,
        'space:broadcast-doc-invalidation',
        message => !message.inventoryChanged
      );
      const update = Buffer.from(createYjsUpdateBase64(), 'base64');
      await db.snapshot.update({
        where: { workspaceId_id: { workspaceId: workspace.id, id: docId } },
        data: { blob: update, updatedAt: new Date() },
      });
      await app.get(EventBus).emitAsync('doc.updates.pushed', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
        updates: [update],
        timestamp: Date.now(),
      });
      try {
        await noEarlyUpdate;
        t.is(reads, 1);
        resume[0].resolve();
        await captured[1].promise;
        t.not((await invalidation).inventoryChanged, true);
        unwrapResponse(
          t,
          await emitWithAck(ownerSocket, 'space:join-batch', join)
        );
        const repaired = unwrapResponse(
          t,
          await emitWithAck<{ missing: string }>(
            ownerSocket,
            'space:load-doc',
            {
              spaceType: 'workspace',
              spaceId: workspace.id,
              docId,
            }
          )
        );
        const repairedDoc = new Doc();
        applyUpdate(repairedDoc, Buffer.from(repaired.missing, 'base64'));
        t.is(repairedDoc.getMap('m').get('k'), 'v');
        repairedDoc.destroy();
        const noRevokedUpdate = expectNoEvent(
          collaboratorSocket,
          'space:broadcast-doc-updates'
        );
        resume[1].resolve();
        await Promise.all([oldRevalidation, newRevalidation, noRevokedUpdate]);
        t.is(reads, 2);
        t.is(ownerReads, 3);
      } finally {
        for (const pending of resume) pending.resolve();
        await Promise.all([oldRevalidation, newRevalidation]);
        permissionStub.restore();
      }
      const revokedLoad = getErrorResponse(
        t,
        await emitWithAck(collaboratorSocket, 'space:load-doc', {
          spaceType: 'workspace',
          spaceId: workspace.id,
          docId,
        })
      );
      t.is(revokedLoad.name, 'NOT_IN_SPACE');
    }
    const staleGenerationLoad = getErrorResponse(
      t,
      await emitWithAck(collaboratorSocket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
      })
    );
    t.snapshot(stableError(staleGenerationLoad, workspace.id));
    await app.get(EventBus).emitAsync('backendRuntime.invalidation', {
      version: 1,
      kind: 'workspaceInventoryChanged',
      workspaceId: workspace.id,
      docId,
    });

    const revokedPush = getErrorResponse(
      t,
      await emitWithAck(collaboratorSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.snapshot(stableError(revokedPush, workspace.id));
    t.is(
      await db.update.count({
        where: { workspaceId: workspace.id, id: docId },
      }),
      0
    );

    unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:join-batch', {
        spaces: [
          { spaceType: 'workspace', spaceId: workspace.id },
          { spaceType: 'workspace', spaceId: workspace.id, docId },
        ],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      })
    );

    const noRevokedUpdate = expectNoEvent(
      collaboratorSocket,
      'space:broadcast-doc-updates'
    );
    unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    await noRevokedUpdate;

    const otherDocId = 'generation-race-unrelated-doc';
    await createSnapshot(db, {
      workspaceId: workspace.id,
      docId: otherDocId,
      userId: owner.id,
    });
    const otherDocJoin = {
      ...join,
      spaces: [
        ...join.spaces,
        { spaceType: 'workspace', spaceId: workspace.id, docId: otherDocId },
      ],
    };
    for (const socket of [ownerSocket, otherOwnerSocket]) {
      unwrapResponse(
        t,
        await emitWithAck(socket, 'space:join-batch', otherDocJoin)
      );
    }
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const checkedDocs: string[][] = [];
    const permissionStub = Sinon.stub(
      permissionService,
      'batchDocPermissions'
    ).callsFake(async input => {
      const result = await batchPermissions(input);
      if (input.userId === owner.id) {
        checkedDocs.push(input.docs.map(doc => doc.docId).sort());
        if (checkedDocs.length === 1) {
          captured.resolve();
          await resume.promise;
        }
      }
      return result;
    });
    const workspaceCheck = app
      .get(EventBus)
      .emitAsync('workspace.updated', updatedWorkspace);
    await captured.promise;
    await db.$executeRaw`
      UPDATE workspace_sync_permission_generations
      SET generation = generation + 1
      WHERE workspace_id = ${workspace.id}
    `;
    const docCheck = app
      .get(EventBus)
      .emitAsync('backendRuntime.invalidation', {
        version: 1,
        kind: 'workspaceInventoryChanged',
        ...changed,
      });
    try {
      resume.resolve();
      await Promise.all([workspaceCheck, docCheck]);
    } finally {
      resume.resolve();
      await Promise.all([workspaceCheck, docCheck]);
      permissionStub.restore();
    }
    t.deepEqual(checkedDocs, [
      [docId, otherDocId, unrelatedDocId].sort(),
      [docId, otherDocId, unrelatedDocId].sort(),
    ]);
    const receivedAfterRace = waitForEvent<{ docId: string }>(
      ownerSocket,
      'space:broadcast-doc-updates'
    );
    unwrapResponse(
      t,
      await emitWithAck(otherOwnerSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: otherDocId,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.is((await receivedAfterRace).docId, otherDocId);
  } finally {
    ownerSocket.disconnect();
    otherOwnerSocket.disconnect();
    collaboratorSocket.disconnect();
  }
});

test('awareness requires Doc.Read but not Doc.Update', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner, cookieHeader: ownerCookie } = await login(app);
  const { user: reader, cookieHeader: readerCookie } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'awareness-reader-doc';

  await models.workspaceUser.set(
    workspace.id,
    reader.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  await models.docUser.set(workspace.id, docId, reader.id, DocRole.Reader);
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
  });

  const ownerSocket = createClient(url, ownerCookie);
  const readerSocket = createClient(url, readerCookie);
  try {
    await Promise.all([
      waitForConnect(ownerSocket),
      waitForConnect(readerSocket),
    ]);

    for (const socket of [ownerSocket, readerSocket]) {
      const response = unwrapResponse(
        t,
        await emitWithAck<{ clientId: string; success: boolean }>(
          socket,
          'space:join-batch',
          {
            spaces: [
              { spaceType: 'workspace', spaceId: workspace.id },
              { spaceType: 'workspace', spaceId: workspace.id, docId },
            ],
            protocolVersion: 2,
            clientVersion: '0.27.5',
          }
        )
      );
      t.true(response.success);
    }

    const receivedAwareness = waitForEvent<{
      docId: string;
      awarenessUpdate: string;
    }>(readerSocket, 'space:broadcast-awareness-update');
    ownerSocket.emit('space:update-awareness', {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId,
      awarenessUpdate: 'AQID',
    });
    t.deepEqual(await receivedAwareness, {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId,
      awarenessUpdate: 'AQID',
    });

    // Plugins let readers appear to others as viewers.
    const fromReader = waitForEvent<{
      docId: string;
      awarenessUpdate: string;
    }>(ownerSocket, 'space:broadcast-awareness-update');
    readerSocket.emit('space:update-awareness', {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId,
      awarenessUpdate: 'BAUG',
    });
    t.deepEqual(await fromReader, {
      spaceType: 'workspace',
      spaceId: workspace.id,
      docId,
      awarenessUpdate: 'BAUG',
    });

    const updateError = getErrorResponse(
      t,
      await emitWithAck(readerSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.is(updateError.name, 'DOC_ACTION_DENIED');
  } finally {
    ownerSocket.disconnect();
    readerSocket.disconnect();
  }
});

test('active users metric should dedupe multiple sockets for one user', async t => {
  const db = app.get(PrismaClient);
  await ensureSyncActiveUsersTable(db);

  const { cookieHeader } = await login(app);
  const first = createClient(url, cookieHeader);
  const second = createClient(url, cookieHeader);

  try {
    await Promise.all([waitForConnect(first), waitForConnect(second)]);
    await waitForActiveUsers(db, 1);
    t.pass();
  } finally {
    first.disconnect();
    second.disconnect();
    await Promise.all([waitForDisconnect(first), waitForDisconnect(second)]);
  }
});

test('workspace sync delete-doc should enforce doc permissions', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner, cookieHeader: ownerCookieHeader } = await login(app);
  const { user: collaborator, cookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'private-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    {
      status: WorkspaceMemberStatus.Accepted,
    }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  const rootBlob = addDocToRootDoc(Buffer.from([0, 0]), docId, docId);
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId: workspace.id,
    userId: owner.id,
    blob: rootBlob,
  });
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
  });

  const socket = createClient(url, cookieHeader);
  const ownerSocket = createClient(url, ownerCookieHeader);

  try {
    await Promise.all([waitForConnect(socket), waitForConnect(ownerSocket)]);

    const join = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        socket,
        'space:join-batch',
        {
          spaces: [{ spaceType: 'workspace', spaceId: workspace.id }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(join.success);

    const error = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:delete-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
      })
    );
    t.true(error.message.includes('Doc.Delete'));

    const userdataError = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:delete-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: `userdata$${owner.id}$${workspace.id}$docIntegrationRef`,
      })
    );
    t.is(userdataError.name, 'DOC_ACTION_DENIED');

    const ownerJoin = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        ownerSocket,
        'space:join-batch',
        {
          spaces: [
            { spaceType: 'workspace', spaceId: workspace.id },
            {
              spaceType: 'workspace',
              spaceId: workspace.id,
              docId: workspace.id,
            },
          ],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(ownerJoin.success);

    const staleRoot = new Doc();
    applyUpdate(staleRoot, rootBlob);
    const state = encodeStateVector(staleRoot);
    const pages = staleRoot.getMap('meta').get('pages') as {
      get(index: number): { set(key: string, value: unknown): void };
    };
    pages.get(0).set('trash', true);
    const rootReceipt = unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: workspace.id,
        intent: 'update',
        update: Buffer.from(encodeStateAsUpdate(staleRoot, state)).toString(
          'base64'
        ),
      })
    );
    t.truthy(rootReceipt);
    t.is(
      (
        await db.workspaceDoc.findUnique({
          where: { workspaceId_docId: { workspaceId: workspace.id, docId } },
        })
      )?.lifecycleState ?? null,
      null
    );

    unwrapResponse(
      t,
      await emitWithAck(ownerSocket, 'space:delete-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
      })
    );
    t.is(
      await db.snapshot.count({
        where: { workspaceId: workspace.id, id: docId },
      }),
      0
    );

    await db.$executeRaw`DELETE FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle_activation' AND scope='global'`;
    const legacyWorkspace = await models.workspace.create(owner.id);
    await models.workspaceUser.set(
      legacyWorkspace.id,
      collaborator.id,
      WorkspaceRole.Collaborator,
      { status: WorkspaceMemberStatus.Accepted }
    );
    const logicalId = 'legacy-delete-page';
    const physicalId = 'legacy-delete-guid';
    const otherLogicalId = 'other-page-using-logical-id';
    const legacyRoot = new Doc();
    const legacyPages = new YArray<YMap<unknown>>();
    legacyRoot.getMap('meta').set('pages', legacyPages);
    legacyPages.push([new YMap([['id', logicalId]])]);
    legacyRoot.getMap('spaces').set(logicalId, new Doc({ guid: physicalId }));
    for (const id of [logicalId, physicalId, legacyWorkspace.id]) {
      await createSnapshot(db, {
        workspaceId: legacyWorkspace.id,
        docId: id,
        userId: owner.id,
        ...(id === legacyWorkspace.id
          ? { blob: Buffer.from(encodeStateAsUpdate(legacyRoot)) }
          : {}),
      });
    }
    const saveRoot = () =>
      db.snapshot.update({
        where: {
          workspaceId_id: {
            workspaceId: legacyWorkspace.id,
            id: legacyWorkspace.id,
          },
        },
        data: {
          blob: Buffer.from(encodeStateAsUpdate(legacyRoot)),
          updatedAt: new Date(),
        },
      });
    await models.doc.setDefaultRole(
      legacyWorkspace.id,
      logicalId,
      DocRole.None
    );
    await models.doc.setDefaultRole(
      legacyWorkspace.id,
      physicalId,
      DocRole.Manager
    );
    for (const id of [logicalId, physicalId]) {
      await app.get(BackendRuntimeProvider).executeDomainCommandV1({
        command: 'publish_doc',
        actorUserId: owner.id,
        workspaceId: legacyWorkspace.id,
        docId: id,
        mode: 0,
      });
    }
    for (const id of [logicalId, physicalId]) {
      await app
        .GET(`/api/workspaces/${legacyWorkspace.id}/public-docs/${id}`)
        .expect(200);
    }
    const legacySocket = createClient(url, cookieHeader);
    try {
      await waitForConnect(legacySocket);
      unwrapResponse(
        t,
        await emitWithAck(legacySocket, 'space:join-batch', {
          spaces: [{ spaceType: 'workspace', spaceId: legacyWorkspace.id }],
          protocolVersion: 1,
          clientVersion: '0.27.5',
        })
      );
      const request = {
        spaceType: 'workspace',
        spaceId: legacyWorkspace.id,
        docId: logicalId,
        physicalDocId: physicalId,
        lifecycle: 'delete',
      };
      t.is(
        getErrorResponse(
          t,
          await emitWithAck(legacySocket, 'space:doc-lifecycle', request)
        ).name,
        'DOC_ACTION_DENIED'
      );
      t.is(
        await db.snapshot.count({
          where: {
            workspaceId: legacyWorkspace.id,
            id: { in: [logicalId, physicalId] },
          },
        }),
        2
      );
      t.is(
        await db.workspaceDoc.count({
          where: { workspaceId: legacyWorkspace.id, lifecycleState: 'deleted' },
        }),
        0
      );
      await models.doc.setDefaultRole(
        legacyWorkspace.id,
        logicalId,
        DocRole.Manager
      );
      legacyPages.push([new YMap([['id', otherLogicalId]])]);
      legacyRoot
        .getMap('spaces')
        .set(otherLogicalId, new Doc({ guid: logicalId }));
      await saveRoot();
      t.is(
        getErrorResponse(
          t,
          await emitWithAck(legacySocket, 'space:doc-lifecycle', request)
        ).name,
        'BAD_REQUEST'
      );
      t.is(
        await db.snapshot.count({
          where: {
            workspaceId: legacyWorkspace.id,
            id: { in: [logicalId, physicalId] },
          },
        }),
        2
      );
      legacyPages.delete(1);
      legacyRoot.getMap('spaces').delete(otherLogicalId);
      await saveRoot();
      const deleted = unwrapResponse(
        t,
        await emitWithAck<{ timestamp: number; deletedDocIds: string[] }>(
          legacySocket,
          'space:doc-lifecycle',
          request
        )
      );
      t.deepEqual(deleted.deletedDocIds.sort(), [logicalId, physicalId].sort());
      t.is(
        await db.snapshot.count({
          where: {
            workspaceId: legacyWorkspace.id,
            id: { in: [logicalId, physicalId] },
          },
        }),
        0
      );
      const tombstones = await db.workspaceDoc.findMany({
        where: { workspaceId: legacyWorkspace.id, lifecycleState: 'deleted' },
        orderBy: { docId: 'asc' },
      });
      t.is(tombstones.length, 2);
      legacyPages.delete(0);
      legacyRoot.getMap('spaces').delete(logicalId);
      await saveRoot();
      const confirmed = unwrapResponse(
        t,
        await emitWithAck<{ timestamp: number; deletedDocIds: string[] }>(
          legacySocket,
          'space:doc-lifecycle',
          request
        )
      );
      t.deepEqual(confirmed, deleted);
      t.deepEqual(
        await db.workspaceDoc.findMany({
          where: { workspaceId: legacyWorkspace.id, lifecycleState: 'deleted' },
          orderBy: { docId: 'asc' },
        }),
        tombstones
      );
      getErrorResponse(
        t,
        await emitWithAck(legacySocket, 'space:push-doc-update', {
          spaceType: 'workspace',
          spaceId: legacyWorkspace.id,
          docId: physicalId,
          intent: 'create',
          update: Buffer.from([0, 0]).toString('base64'),
        })
      );
      for (const id of [logicalId, physicalId])
        await app
          .GET(`/api/workspaces/${legacyWorkspace.id}/public-docs/${id}`)
          .expect(403);
      await createSnapshot(db, {
        workspaceId: legacyWorkspace.id,
        docId: physicalId,
        userId: owner.id,
      });
      for (const id of [logicalId, physicalId])
        await app
          .GET(`/api/workspaces/${legacyWorkspace.id}/public-docs/${id}`)
          .expect(403);
      legacyPages.push([new YMap([['id', otherLogicalId]])]);
      legacyRoot
        .getMap('spaces')
        .set(otherLogicalId, new Doc({ guid: logicalId }));
      await saveRoot();
      t.deepEqual(
        unwrapResponse(
          t,
          await emitWithAck(legacySocket, 'space:doc-lifecycle', request)
        ),
        deleted
      );
      t.deepEqual(
        await db.workspaceDoc.findMany({
          where: { workspaceId: legacyWorkspace.id, lifecycleState: 'deleted' },
          orderBy: { docId: 'asc' },
        }),
        tombstones
      );
      const freshPhysicalId = 'fresh-source-after-delete';
      await createSnapshot(db, {
        workspaceId: legacyWorkspace.id,
        docId: freshPhysicalId,
        userId: owner.id,
      });
      getErrorResponse(
        t,
        await emitWithAck(legacySocket, 'space:doc-lifecycle', {
          ...request,
          physicalDocId: freshPhysicalId,
        })
      );
      t.is(
        await db.snapshot.count({
          where: { workspaceId: legacyWorkspace.id, id: freshPhysicalId },
        }),
        1
      );
      const absentLogicalId = 'absent-logical-namespace';
      legacyPages.push([new YMap([['id', absentLogicalId]])]);
      legacyRoot
        .getMap('spaces')
        .set(absentLogicalId, new Doc({ guid: freshPhysicalId }));
      await saveRoot();
      const absentDeleted = unwrapResponse(
        t,
        await emitWithAck<{ deletedDocIds: string[] }>(
          legacySocket,
          'space:doc-lifecycle',
          { ...request, docId: absentLogicalId, physicalDocId: freshPhysicalId }
        )
      );
      t.deepEqual(
        absentDeleted.deletedDocIds.sort(),
        [absentLogicalId, freshPhysicalId].sort()
      );
      t.is(
        (
          await db.workspaceDoc.findUnique({
            where: {
              workspaceId_docId: {
                workspaceId: legacyWorkspace.id,
                docId: absentLogicalId,
              },
            },
          })
        )?.lifecycleState,
        'deleted'
      );
    } finally {
      legacySocket.disconnect();
      legacyRoot.destroy();
    }
  } finally {
    socket.disconnect();
    ownerSocket.disconnect();
  }
});

test('workspace sync load-doc requires an active document subscription', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner } = await login(app);
  const { user: collaborator, cookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'private-load-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    {
      status: WorkspaceMemberStatus.Accepted,
    }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  await models.docUser.set(
    workspace.id,
    docId,
    collaborator.id,
    DocRole.Reader
  );
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
  });

  const socket = createClient(url, cookieHeader);

  try {
    await waitForConnect(socket);

    const join = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        socket,
        'space:join-batch',
        {
          spaces: [{ spaceType: 'workspace', spaceId: workspace.id }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(join.success);

    const error = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
      })
    );
    t.snapshot(stableError(error, workspace.id));

    const userdataError = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:load-doc', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: `userdata$${owner.id}$${workspace.id}$favorite`,
      })
    );
    t.is(userdataError.name, 'NOT_IN_SPACE');
    const joinDoc = () =>
      emitWithAck(socket, 'space:join-batch', {
        spaces: [{ spaceType: 'workspace', spaceId: workspace.id, docId }],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      });
    for (const renewed of [false, true]) {
      await models.docUser.set(
        workspace.id,
        docId,
        collaborator.id,
        DocRole.Reader
      );
      unwrapResponse(t, await joinDoc());
      const reader = app.get(DocReader);
      const load = reader.getDocDiff.bind(reader);
      const race = Sinon.stub(reader, 'getDocDiff').callsFake(
        async (...args) => {
          const result = await load(...args);
          const where = {
            workspaceId: workspace.id,
            docId,
            principalType: 'user',
            principalId: collaborator.id,
          };
          if (renewed) {
            await db.docGrant.updateMany({ where, data: { role: 'editor' } });
            unwrapResponse(t, await joinDoc());
          } else {
            await db.docGrant.deleteMany({ where });
          }
          return result;
        }
      );
      try {
        const raced = getErrorResponse(
          t,
          await emitWithAck(socket, 'space:load-doc', {
            spaceType: 'workspace',
            spaceId: workspace.id,
            docId,
          })
        );
        t.is(raced.name, 'NOT_IN_SPACE');
      } finally {
        race.restore();
      }
      if (renewed)
        unwrapResponse(
          t,
          await emitWithAck(socket, 'space:load-doc', {
            spaceType: 'workspace',
            spaceId: workspace.id,
            docId,
          })
        );
    }
  } finally {
    socket.disconnect();
  }
});

test('workspace sync push-doc-update should enforce doc update permissions', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner } = await login(app);
  const { user: collaborator, cookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const docId = 'readonly-push-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    {
      status: WorkspaceMemberStatus.Accepted,
    }
  );
  await models.doc.setDefaultRole(workspace.id, docId, DocRole.None);
  await models.docUser.set(
    workspace.id,
    docId,
    collaborator.id,
    DocRole.Reader
  );
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId,
    userId: owner.id,
  });

  const socket = createClient(url, cookieHeader);

  try {
    await waitForConnect(socket);

    const join = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        socket,
        'space:join-batch',
        {
          spaces: [
            { spaceType: 'workspace', spaceId: workspace.id },
            { spaceType: 'workspace', spaceId: workspace.id, docId },
          ],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(join.success);

    const error = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.true(error.message.includes('Doc.Update'));

    const userdataError = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: `userdata$${owner.id}$${workspace.id}$settings`,
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.is(userdataError.name, 'NOT_IN_SPACE');

    const malformedDatabaseError = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:push-doc-update', {
        spaceType: 'workspace',
        spaceId: workspace.id,
        docId: 'db$docProperties',
        intent: 'update',
        update: createYjsUpdateBase64(),
      })
    );
    t.is(malformedDatabaseError.name, 'NOT_IN_SPACE');

    const updates = await db.update.count({
      where: {
        workspaceId: workspace.id,
        id: docId,
      },
    });
    t.is(updates, 0);
  } finally {
    socket.disconnect();
  }
});

test('workspace sync load-doc-timestamps should filter unreadable docs', async t => {
  const db = app.get(PrismaClient);
  const models = app.get(Models);
  const { user: owner } = await login(app);
  const { user: collaborator, cookieHeader } = await login(app);
  const workspace = await models.workspace.create(owner.id);
  const privateDocId = 'private-timestamp-doc';
  const readableDocId = 'readable-timestamp-doc';

  await models.workspaceUser.set(
    workspace.id,
    collaborator.id,
    WorkspaceRole.Collaborator,
    {
      status: WorkspaceMemberStatus.Accepted,
    }
  );
  await models.doc.setDefaultRole(workspace.id, privateDocId, DocRole.None);
  await models.doc.setDefaultRole(workspace.id, readableDocId, DocRole.None);
  await models.docUser.set(
    workspace.id,
    readableDocId,
    collaborator.id,
    DocRole.Reader
  );
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId: privateDocId,
    userId: owner.id,
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
  });
  await createSnapshot(db, {
    workspaceId: workspace.id,
    docId: readableDocId,
    userId: owner.id,
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  });

  const socket = createClient(url, cookieHeader);

  try {
    await waitForConnect(socket);

    const join = unwrapResponse(
      t,
      await emitWithAck<{ clientId: string; success: boolean }>(
        socket,
        'space:join-batch',
        {
          spaces: [{ spaceType: 'workspace', spaceId: workspace.id }],
          protocolVersion: 2,
          clientVersion: '0.27.5',
        }
      )
    );
    t.true(join.success);

    const timestamps = unwrapResponse(
      t,
      await emitWithAck<Record<string, number>>(
        socket,
        'space:load-doc-timestamps',
        {
          spaceType: 'workspace',
          spaceId: workspace.id,
        }
      )
    );

    t.false(privateDocId in timestamps);
    t.true(readableDocId in timestamps);
    await models.doc.publish(workspace.id, readableDocId);
    await db.workspaceMember.updateMany({
      where: { workspaceId: workspace.id, userId: collaborator.id },
      data: { state: 'suspended' },
    });
    const denied = getErrorResponse(
      t,
      await emitWithAck(socket, 'space:load-doc-timestamps', {
        spaceType: 'workspace',
        spaceId: workspace.id,
      })
    );
    t.is(denied.name, 'SPACE_ACCESS_DENIED');
  } finally {
    socket.disconnect();
  }
});

async function historyFixture(
  t: ExecutionContext,
  shared = false,
  sizeMiB = 0
) {
  const db = app.get(PrismaClient);
  if (shared)
    await db.$executeRaw`DELETE FROM storage_reconciliation_checkpoints WHERE kind='workspace_doc_lifecycle_activation' AND scope='global'`;
  const models = app.get(Models);
  const owner = await loginWithCookie(app);
  const member = await loginWithCookie(app);
  const outsider = await loginWithCookie(app);
  const { id: workspaceId } = await models.workspace.create(owner.user.id);
  const docId = 'note-history';
  await models.workspaceUser.set(
    workspaceId,
    member.user.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  const body = new Doc({ guid: docId });
  const blocks = body.getMap('blocks');
  const root = new YMap<unknown>();
  const paragraph = new YMap<unknown>();
  const title = new YText('عنوان قدیمی');
  const content = new YText(
    sizeMiB ? 'A'.repeat(sizeMiB * 1024 * 1024) : 'Hello'
  );
  blocks.set('root', root);
  root.set('sys:id', 'root');
  root.set('sys:flavour', 'affine:page');
  root.set('prop:title', title);
  const children = new YArray<string>();
  children.push(['part']);
  root.set('sys:children', children);
  blocks.set('part', paragraph);
  paragraph.set('sys:id', 'part');
  paragraph.set('sys:flavour', 'affine:paragraph');
  paragraph.set('prop:text', content);
  content.format(0, 5, { bold: true });
  body.getText('ext-text:test').insert(0, 'first');
  body.getMap('ext:items').set('n', 1);
  const earlier = Buffer.from(encodeStateAsUpdate(body));
  title.delete(0, title.length);
  title.insert(0, 'Today');
  content.delete(0, content.length);
  content.insert(0, sizeMiB ? 'B'.repeat(sizeMiB * 1024 * 1024) : 'new words');
  body.getText('ext-text:test').insert(5, ' second');
  body.getMap('ext:items').set('n', 2);
  const now = Date.now();
  const ticket = now - 120000;
  const store = async (
    timestamp: number,
    blob: Buffer,
    expiresAt = now + 86400000,
    createdBy = member.user.id
  ) => {
    await db.snapshotHistory.create({
      data: {
        workspaceId,
        id: docId,
        timestamp: new Date(timestamp),
        expiredAt: new Date(expiresAt),
        blob,
        createdBy,
      },
    });
  };
  await store(ticket, earlier);
  await store(ticket - 1, earlier, now + 86400000, owner.user.id);
  await store(ticket - 2, earlier, now - 30000);
  await createSnapshot(db, {
    workspaceId,
    docId,
    userId: owner.user.id,
    blob: Buffer.from(encodeStateAsUpdate(body)),
    state: Buffer.from(encodeStateVector(body)),
    updatedAt: new Date(now - 30000),
  });
  if (shared) {
    const index = new Doc({ guid: workspaceId });
    const pages = new YArray<YMap<unknown>>();
    index.getMap('meta').set('pages', pages);
    for (const id of [docId, 'other']) {
      const page = new YMap<unknown>();
      page.set('title', id === docId ? 'Today' : 'Keep');
      page.set('id', id);
      page.set('tags', ['keep']);
      pages.push([page]);
    }
    await createSnapshot(db, {
      workspaceId,
      docId: workspaceId,
      userId: owner.user.id,
      blob: Buffer.from(encodeStateAsUpdate(index)),
      state: Buffer.from(encodeStateVector(index)),
    });
  }
  await models.doc.setDefaultRole(workspaceId, docId, DocRole.None);
  const grant = (role: DocRole) =>
    models.docUser.set(workspaceId, docId, member.user.id, role);
  await grant(DocRole.Reader);
  const [a, b, c, other] = [owner, member, outsider, owner].map(user =>
    createClient(url, user.cookieHeader)
  );
  t.teardown(() => {
    for (const socket of [a, b, c, other]) socket.disconnect();
  });
  await Promise.all([a, b, c, other].map(socket => waitForConnect(socket)));
  const target = { workspaceId, docId };
  const query = (socket: SocketIOClient, before?: number, limit = 1) =>
    realtimeRequest(socket, 'doc.history.list', { ...target, before, limit });
  const read = (
    socket: SocketIOClient,
    timestamp = ticket,
    mode: 'preview' | 'compare' | 'check' = 'compare'
  ) =>
    realtimeRequest(socket, 'doc.history.inspect', {
      ...target,
      timestamp,
      mode,
    });
  const prepare = (socket: SocketIOClient, timestamp = ticket) =>
    realtimeRequest(socket, 'doc.history.review', { ...target, timestamp });
  const review = async (socket: SocketIOClient, timestamp = ticket) => {
    const data = unwrapResponse(t, await prepare(socket, timestamp));
    if ('error' in data) throw new Error(data.error);
    t.is(data.sharedTitle, shared ? 'Today' : null);
    t.is(data.review.title, 'عنوان قدیمی');
    return data.review;
  };
  const apply = (socket: SocketIOClient, review: HistoryReview) =>
    realtimeRequest(socket, 'doc.history.apply', { review });
  return {
    a,
    b,
    c,
    other,
    owner,
    member,
    workspaceId,
    docId,
    query,
    read,
    prepare,
    apply,
    review,
    db,
    grant,
    ticket,
    earlier,
    body,
    content,
    store,
    models,
  };
}

test('Z09 three live replicas merge offline text and keys, stop writes and broadcasts on role changes', async t => {
  const { a, other, b, grant, workspaceId, docId, models, member } =
    await historyFixture(t);
  const clients = [a, other, b];
  const base = { spaceType: 'workspace', spaceId: workspaceId };
  const doc = { ...base, docId };
  const join = async (socket: SocketIOClient) =>
    unwrapResponse(
      t,
      await emitWithAck(socket, 'space:join-batch', {
        spaces: [base, doc],
        protocolVersion: 2,
        clientVersion: '0.27.5',
      })
    );
  const load = async (
    socket: SocketIOClient,
    replica = new Doc({ guid: docId })
  ) => {
    const { missing } = unwrapResponse(
      t,
      await emitWithAck<{ missing: string }>(socket, 'space:load-doc', doc)
    );
    applyUpdate(replica, Buffer.from(missing, 'base64'));
    return replica;
  };
  const key = 'ext:org.example.sync:part';
  const text = 'ext-text:org.example.sync:caption:part';
  const edit = (replica: Doc, value: string) => {
    const vector = encodeStateVector(replica);
    replica.transact(() => {
      replica.getMap(key).set(value, true);
      replica.getText(text).insert(0, value);
    });
    return Buffer.from(encodeStateAsUpdate(replica, vector)).toString('base64');
  };
  const push = (socket: SocketIOClient, update: string) =>
    emitWithAck(socket, 'space:push-doc-update', {
      ...doc,
      intent: 'update',
      update,
    });
  await grant(DocRole.Editor);
  await Promise.all(clients.map(join));
  const replicas = await Promise.all(clients.map(client => load(client)));
  b.disconnect();
  const updates = replicas.map((replica, i) =>
    edit(replica, ['a', 'ب', 'c'][i])
  );
  for (const result of await Promise.all([
    push(a, updates[0]),
    push(other, updates[1]),
  ]))
    unwrapResponse(t, result);
  b.connect();
  await waitForConnect(b);
  await join(b);
  for (let attempt = 0; attempt < 2; attempt++)
    unwrapResponse(t, await push(b, updates[2]));
  for (const [i, client] of clients.entries()) {
    const merged = await load(client, replicas[i]);
    t.deepEqual(merged.getMap(key).toJSON(), { a: true, ب: true, c: true });
    const result = merged.getText(text).toString();
    t.deepEqual([...result].sort(), ['a', 'c', 'ب']);
    t.is(result, replicas[0].getText(text).toString());
  }
  await grant(DocRole.Reader);
  await join(b);
  const attempted = edit(replicas[2], 'x');
  t.is(getErrorResponse(t, await push(b, attempted)).name, 'DOC_ACTION_DENIED');
  t.false((await load(b)).getMap(key).has('x'));
  await models.docUser.delete(workspaceId, docId, member.user.id);
  await app.get(EventBus).emitAsync('backendRuntime.invalidation', {
    version: 1,
    kind: 'workspaceInventoryChanged',
    workspaceId,
    docId,
  });
  t.is(
    getErrorResponse(t, await emitWithAck(b, 'space:load-doc', doc)).name,
    'NOT_IN_SPACE'
  );
  await Promise.all([join(a), join(other)]);
  const silent = expectNoEvent(b, 'space:broadcast-doc-updates');
  const heard = waitForEvent<{ docId: string }>(
    other,
    'space:broadcast-doc-updates',
    event => event.docId === docId
  );
  unwrapResponse(t, await push(a, edit(replicas[0], 'z')));
  await Promise.all([silent, heard]);
  const final = (await load(other)).getMap(key);
  t.true(final.has('z'));
  t.false(final.has('x'));
});

function saveFixtureIndex(db: PrismaClient, workspaceId: string, index: Doc) {
  return db.snapshot.update({
    where: { workspaceId_id: { workspaceId, id: workspaceId } },
    data: {
      blob: Buffer.from(encodeStateAsUpdate(index)),
      state: Buffer.from(encodeStateVector(index)),
      updatedAt: new Date(),
    },
  });
}

test('document catalog reads active, permitted notes in pages and follows changed grants', async t => {
  const { a, b, c, owner, member, workspaceId, docId, db, models, grant } =
    await historyFixture(t);
  const scope = { workspaceId, accountId: member.user.id };
  const page = (after?: string, limit = 1) =>
    realtimeRequest(b, 'workspace.documents.page', { ...scope, after, limit });
  const ownerPage = () =>
    realtimeRequest(a, 'workspace.documents.page', {
      workspaceId,
      accountId: owner.user.id,
      limit: 100,
    });
  t.deepEqual(unwrapResponse(t, await page()), {
    ...scope,
    ids: [docId],
    hasMore: false,
  });
  for (const key of [
    'a-private',
    'z-visible',
    'x-trashed',
    'y-blocked',
    'z-deleted',
    workspaceId,
  ]) {
    await createSnapshot(db, {
      workspaceId,
      docId: key,
      userId: owner.user.id,
    });
    if (key !== workspaceId)
      await models.doc.setDefaultRole(
        workspaceId,
        key,
        key === 'a-private' ? DocRole.None : DocRole.Reader
      );
  }
  for (const [id, change] of [
    ['x-trashed', { lifecycleState: 'trashed' as const }],
    ['z-deleted', { lifecycleState: 'deleted' as const }],
    ['y-blocked', { blocked: true }],
  ] as const) {
    await db.workspaceDoc.upsert({
      where: { workspaceId_docId: { workspaceId, docId: id } },
      create: { workspaceId, docId: id, ...change },
      update: change,
    });
  }
  t.deepEqual(unwrapResponse(t, await page()), {
    ...scope,
    ids: [docId],
    hasMore: true,
  });
  t.deepEqual(unwrapResponse(t, await page(docId)), {
    ...scope,
    ids: ['z-visible'],
    hasMore: false,
  });
  const subset = (only: string[]) =>
    realtimeRequest(b, 'workspace.documents.page', {
      ...scope,
      only,
      limit: 100,
    });
  t.deepEqual(
    unwrapResponse(
      t,
      await subset([
        'x-trashed',
        'y-blocked',
        docId,
        'a-private',
        'z-deleted',
        workspaceId,
        'missing',
      ])
    ),
    { ...scope, ids: [docId], hasMore: false }
  );
  t.deepEqual(unwrapResponse(t, await subset(['z-visible', docId])).ids, [
    docId,
    'z-visible',
  ]);
  for (const invalid of [
    [],
    [docId, docId],
    ['..'],
    Array.from({ length: 101 }, (_, i) => 'id-' + i),
  ])
    t.truthy(getErrorResponse(t, await subset(invalid)));
  t.deepEqual(unwrapResponse(t, await page('z-visible')).ids, []);
  t.deepEqual(unwrapResponse(t, await ownerPage()).ids, [
    'a-private',
    docId,
    'z-visible',
  ]);
  t.truthy(
    getErrorResponse(
      t,
      await realtimeRequest(a, 'workspace.documents.page', {
        ...scope,
        limit: 1,
      })
    )
  );
  t.truthy(
    getErrorResponse(
      t,
      await realtimeRequest(c, 'workspace.documents.page', {
        ...scope,
        limit: 1,
      })
    )
  );
  for (const limit of [0, 1.5, 101])
    t.truthy(getErrorResponse(t, await page(undefined, limit)));
  t.truthy(getErrorResponse(t, await page('..')));
  await models.docUser.delete(workspaceId, docId, member.user.id);
  t.deepEqual(unwrapResponse(t, await page()).ids, ['z-visible']);
  t.deepEqual(unwrapResponse(t, await subset([docId])).ids, []);
  await grant(DocRole.Reader);
  t.deepEqual(unwrapResponse(t, await page(undefined, 100)).ids, [
    docId,
    'z-visible',
  ]);
  await models.workspaceUser.delete(workspaceId, member.user.id);
  t.truthy(getErrorResponse(t, await page()));
});

test('document catalog rejects hidden records in shared metadata and scans beyond one batch', async t => {
  const { a, owner, workspaceId, docId, db } = await historyFixture(t, true);
  const page = async (after?: string) =>
    unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.documents.page', {
        workspaceId,
        accountId: owner.user.id,
        after,
        limit: 1,
      })
    );
  const where = { workspaceId_id: { workspaceId, id: workspaceId } };
  const root = await db.snapshot.findUniqueOrThrow({ where });
  const index = new Doc({ guid: workspaceId });
  applyUpdate(index, root.blob);
  const pages = index.getMap('meta').get('pages') as YArray<YMap<unknown>>;
  const current = pages.get(0);
  const save = () => saveFixtureIndex(db, workspaceId, index);
  const snapshot = await db.snapshot.findUniqueOrThrow({
    where: { workspaceId_id: { workspaceId, id: docId } },
  });
  await db.snapshot.createMany({
    data: Array.from({ length: 135 }, (_, i) => ({
      ...snapshot,
      id: 'a-unlisted-' + i,
    })),
  });
  t.deepEqual((await page()).ids, [docId]);
  t.deepEqual(
    unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.documents.page', {
        workspaceId,
        accountId: owner.user.id,
        only: ['a-unlisted-0'],
        limit: 1,
      })
    ).ids,
    []
  );
  t.false((await page()).hasMore);
  current.set('trash', true);
  await save();
  t.deepEqual((await page()).ids, []);
  current.delete('trash');
  await save();
  t.deepEqual((await page()).ids, [docId]);
  const duplicate = new YMap<unknown>();
  duplicate.set('id', docId);
  pages.push([duplicate]);
  await save();
  t.deepEqual((await page()).ids, []);
  pages.delete(pages.length - 1, 1);
  index.getMap('spaces').set('alias', new Doc({ guid: docId }));
  await save();
  t.deepEqual((await page()).ids, []);
});

test('workspace inbox counts authorized targets only, pages through equal timestamps and marks once', async t => {
  const { a, b, c, owner, member, workspaceId, docId, db, models, grant } =
    await historyFixture(t);
  const scope = { accountId: member.user.id, workspaceId };
  const page = (
    after?: { id: string; createdAt: number },
    unreadOnly = false
  ) =>
    realtimeRequest(b, 'inbox.page', { ...scope, after, unreadOnly, limit: 2 });
  const get = (id: string) => realtimeRequest(b, 'inbox.get', { ...scope, id });
  const mark = (id: string) =>
    realtimeRequest(b, 'inbox.mark-read', { ...scope, id });
  const count = async () =>
    unwrapResponse(t, await realtimeRequest(b, 'inbox.unread', scope)).count;
  t.is(await count(), 0);
  const hidden = 'private-doc';
  await createSnapshot(db, {
    workspaceId,
    docId: hidden,
    userId: owner.user.id,
  });
  await models.doc.setDefaultRole(workspaceId, hidden, DocRole.None);
  const time = new Date();
  const base = { workspaceId, createdByUserId: owner.user.id };
  const common = {
    userId: member.user.id,
    createdAt: time,
    level: 'Default' as const,
  };
  const mention = (id: string, doc = docId) => ({
    ...common,
    id,
    type: 'Mention' as const,
    body: {
      ...base,
      doc: {
        id: doc,
        blockId: 'block',
        mode: 'page',
        title: doc === docId ? 'Today' : 'Private title',
      },
      other: 'omitted',
    },
  });
  const token = 'never-return-this';
  await db.notification.createMany({
    data: [
      ...Array.from({ length: 136 }, (_, i) => mention('hidden-' + i, hidden)),
      mention('a'),
      mention('b'),
      mention('c'),
      { ...mention('d'), read: true },
      { ...mention('foreign'), userId: owner.user.id },
      {
        ...mention('different'),
        body: { ...mention('different').body, workspaceId: 'other' },
      },
      {
        ...common,
        id: 'request',
        type: 'InvitationReviewRequest',
        body: { ...base, inviteId: token },
      },
      {
        ...common,
        id: 'admin',
        userId: owner.user.id,
        type: 'InvitationReviewRequest',
        body: { ...base, inviteId: token },
      },
      {
        ...common,
        id: 'access',
        type: 'InvitationReviewApproved',
        body: { ...base, inviteId: token },
      },
      mention('deleted', 'missing'),
      mention('reserved', workspaceId),
    ],
  });
  t.is(await count(), 4);
  const one = unwrapResponse(t, await page());
  t.deepEqual(
    one.items.map(i => i.id),
    ['d', 'c']
  );
  t.true(one.hasMore);
  t.deepEqual(one.items[0], {
    id: 'd',
    read: true,
    createdAt: time.getTime(),
    senderId: owner.user.id,
    kind: 'mention',
    docId,
    title: 'Today',
    mode: 'page',
    blockId: 'block',
  });
  const next = unwrapResponse(
    t,
    await page({ id: 'c', createdAt: time.getTime() })
  );
  t.deepEqual(
    next.items.map(i => i.id),
    ['b', 'access']
  );
  t.true(next.hasMore);
  const last = unwrapResponse(
    t,
    await page({ id: 'access', createdAt: time.getTime() })
  );
  t.deepEqual(
    last.items.map(i => i.id),
    ['a']
  );
  t.false(last.hasMore);
  t.false(JSON.stringify([one, next, last]).includes(token));
  const ownerPage = unwrapResponse(
    t,
    await realtimeRequest(a, 'inbox.page', {
      workspaceId,
      accountId: owner.user.id,
      unreadOnly: true,
      limit: 20,
    })
  );
  t.true(ownerPage.items.some(i => i.kind === 'invitation-review-request'));
  t.false(JSON.stringify(ownerPage).includes(token));
  for (const id of [
    'hidden-4',
    'request',
    'missing',
    'deleted',
    'reserved',
    'foreign',
    'different',
  ]) {
    t.is(unwrapResponse(t, await get(id)).item, null);
    t.is(unwrapResponse(t, await mark(id)).changed, null);
  }
  t.is(
    (await db.notification.findUniqueOrThrow({ where: { id: 'hidden-4' } }))
      .read,
    false
  );
  t.truthy(
    getErrorResponse(
      t,
      await realtimeRequest(c, 'inbox.page', {
        ...scope,
        limit: 2,
        unreadOnly: false,
      })
    )
  );
  t.truthy(
    getErrorResponse(
      t,
      await realtimeRequest(a, 'inbox.mark-read', { ...scope, id: 'a' })
    )
  );
  for (const limit of [0, 51, 1.5])
    t.truthy(
      getErrorResponse(
        t,
        await realtimeRequest(b, 'inbox.page', {
          ...scope,
          unreadOnly: false,
          limit,
        })
      )
    );
  t.is(unwrapResponse(t, await mark('d')).changed, false);
  const writes = (await Promise.all([mark('c'), mark('c')])).map(
    res => unwrapResponse(t, res).changed
  );
  t.deepEqual(
    writes.sort((x, y) => Number(x) - Number(y)),
    [false, true]
  );
  t.is(await count(), 3);
  t.deepEqual(
    unwrapResponse(t, await page(undefined, true)).items.map(i => i.id),
    ['b', 'access']
  );
  await models.docUser.delete(workspaceId, docId, member.user.id);
  t.is(await count(), 1);
  t.deepEqual(
    unwrapResponse(t, await page()).items.map(i => i.id),
    ['access']
  );
  t.is(unwrapResponse(t, await get('a')).item, null);
  t.is(unwrapResponse(t, await mark('a')).changed, null);
  await grant(DocRole.Reader);
  t.is(await count(), 3);
  await db.workspaceDoc.upsert({
    where: { workspaceId_docId: { workspaceId, docId } },
    create: { workspaceId, docId, lifecycleState: 'deleted' },
    update: { lifecycleState: 'deleted' },
  });
  t.is(await count(), 1);
  await models.workspaceUser.delete(workspaceId, member.user.id);
  t.truthy(getErrorResponse(t, await page()));
  t.truthy(getErrorResponse(t, await mark('access')));
});

test('workspace inbox ignores trashed, unlisted, duplicate and aliased records in a shared index', async t => {
  const { b, db, member, owner, docId, workspaceId } = await historyFixture(
    t,
    true
  );
  const scope = { workspaceId, accountId: member.user.id };
  const item = await db.notification.create({
    data: {
      userId: member.user.id,
      type: 'Mention',
      level: 'Default',
      body: {
        workspaceId,
        createdByUserId: owner.user.id,
        doc: {
          id: docId,
          blockId: 'block',
          mode: 'page',
          title: 'Private in Trash',
        },
      },
    },
  });
  const target = { ...scope, id: item.id };
  const count = async () =>
    unwrapResponse(t, await realtimeRequest(b, 'inbox.unread', scope)).count;
  t.is(await count(), 1);
  const where = { workspaceId_id: { workspaceId, id: workspaceId } };
  const note = await db.snapshot.findUniqueOrThrow({ where });
  const index = new Doc({ guid: workspaceId });
  applyUpdate(index, note.blob);
  const pages = index.getMap('meta').get('pages') as YArray<YMap<unknown>>;
  const current = pages.get(0);
  const save = () => saveFixtureIndex(db, workspaceId, index);
  const hidden = async () => {
    await save();
    t.is(await count(), 0);
    t.is(
      unwrapResponse(t, await realtimeRequest(b, 'inbox.get', target)).item,
      null
    );
    t.is(
      unwrapResponse(t, await realtimeRequest(b, 'inbox.mark-read', target))
        .changed,
      null
    );
    t.false(
      (await db.notification.findUniqueOrThrow({ where: { id: item.id } })).read
    );
  };
  current.set('trash', true);
  current.set('trashDate', Date.now());
  await hidden();
  current.delete('trash');
  current.delete('trashDate');
  await save();
  t.is(await count(), 1);
  const duplicate = new YMap<unknown>();
  duplicate.set('id', docId);
  pages.push([duplicate]);
  await hidden();
  pages.delete(pages.length - 1, 1);
  index.getMap('spaces').set('alias', new Doc({ guid: docId }));
  await hidden();
  index.getMap('spaces').delete('alias');
  await save();
  t.is(await count(), 1);
  pages.delete(0, 1);
  await hidden();
});

test('workspace inbox links native mentions to live comments and replies and hides removed targets', async t => {
  const fixture = await historyFixture(t);
  const { a, b, workspaceId, db, owner, member, grant } = fixture;
  const { review, apply, post } = mentionRequests(fixture);
  const send = async (socket: SocketIOClient, draft: MentionRequest) => {
    const preview = unwrapResponse(t, await review(socket, draft));
    if ('error' in preview) throw new Error(preview.error);
    const result = unwrapResponse(t, await apply(socket, preview.review));
    if ('error' in result || result.status !== 'posted')
      throw new Error('Expected comment');
    return result;
  };
  const list = async (client: SocketIOClient, accountId: string) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'inbox.page', {
        workspaceId,
        accountId,
        limit: 20,
        unreadOnly: false,
      })
    ).items;
  const first = await send(a, post());
  const inbox = await list(b, member.user.id);
  t.is(inbox.length, 1);
  t.like(inbox[0], {
    kind: 'comment-mention',
    threadId: first.id,
    senderId: owner.user.id,
  });
  await grant(DocRole.Commenter);
  const reply = await send(b, post(first.id, owner.user.id));
  const ownerInbox = await list(a, owner.user.id);
  t.is(ownerInbox.length, 1);
  t.like(ownerInbox[0], {
    kind: 'comment-mention',
    threadId: first.id,
    replyId: reply.id,
    senderId: member.user.id,
  });
  const target = {
    workspaceId,
    accountId: owner.user.id,
    id: ownerInbox[0].id,
  };
  // A page-mode reply can belong to a canvas thread. Follow the root.
  await db.comment.update({
    where: { id: first.id },
    data: { content: { mode: 'edgeless' } },
  });
  t.like(
    unwrapResponse(t, await realtimeRequest(a, 'inbox.get', target)).item,
    { mode: 'edgeless' }
  );
  await db.reply.update({
    where: { id: reply.id },
    data: { deletedAt: new Date() },
  });
  t.is(
    unwrapResponse(t, await realtimeRequest(a, 'inbox.get', target)).item,
    null
  );
  t.is(
    unwrapResponse(t, await realtimeRequest(a, 'inbox.mark-read', target))
      .changed,
    null
  );
  t.deepEqual(await list(a, owner.user.id), []);
  await db.reply.update({ where: { id: reply.id }, data: { deletedAt: null } });
  await db.comment.update({
    where: { id: first.id },
    data: { deletedAt: new Date() },
  });
  t.deepEqual(await list(a, owner.user.id), []);
  t.deepEqual(await list(b, member.user.id), []);
});

function mentionRequests(fixture: Awaited<ReturnType<typeof historyFixture>>) {
  const { workspaceId, docId, member } = fixture;
  const note = (text = 'new words', offset = 4): MentionRequest => ({
    requestId: crypto.randomUUID(),
    memberId: member.user.id,
    docTitle: 'Today',
    draft: { kind: 'note', blockId: 'part', offset, text, mode: 'page' },
  });
  const post = (
    threadId: string | null = null,
    memberId = member.user.id
  ): MentionRequest => ({
    requestId: crypto.randomUUID(),
    memberId,
    docTitle: 'Today',
    draft: {
      kind: 'comment',
      threadId,
      snapshot: {
        type: 'page',
        meta: { id: 'doc', tags: [], title: '', createDate: 1000 },
        blocks: {
          type: 'block',
          version: 2,
          id: 'page',
          flavour: 'affine:page',
          props: {},
          children: [
            {
              type: 'block',
              version: 1,
              id: 'note',
              flavour: 'affine:note',
              props: {},
              children: [
                {
                  type: 'block',
                  version: 1,
                  id: 'body',
                  flavour: 'affine:paragraph',
                  props: {
                    type: 'text',
                    collapsed: false,
                    text: {
                      '$blocksuite:internal:text$': true,
                      delta: [
                        { insert: 'سلام ' },
                        {
                          insert: ' ',
                          attributes: { mention: { member: memberId } },
                        },
                      ],
                    },
                  },
                  children: [],
                },
              ],
            },
          ],
        },
      },
    },
  });
  const review = (client: SocketIOClient, request: MentionRequest) =>
    realtimeRequest(client, 'mention.review', { workspaceId, docId, request });
  const apply = (client: SocketIOClient, review: MentionReview) =>
    realtimeRequest(client, 'mention.apply', { review });
  return { note, post, review, apply };
}

for (const shared of [false, true])
  test(
    'native mentions atomically insert and notify on protocol ' +
      (shared ? '1' : '2'),
    async t => {
      const fixture = await historyFixture(t, shared);
      const {
        a,
        b,
        c,
        other,
        owner,
        member,
        docId,
        workspaceId,
        grant,
        read,
        db,
      } = fixture;
      const { note, review, apply } = mentionRequests(fixture);
      const request = note();
      const pending = async () => {
        const response = unwrapResponse(t, await review(a, request));
        if ('error' in response) throw new Error(response.error);
        t.is(response.review.recipient.id, member.user.id);
        t.deepEqual(response.review.others, []);
        t.deepEqual(response.review.request, request);
        return response.review;
      };
      const notices = () =>
        db.notification.findMany({
          where: { userId: member.user.id, type: 'Mention' },
        });
      t.truthy(
        getErrorResponse(
          t,
          await review(b, { ...request, memberId: owner.user.id })
        )
      );
      t.truthy(getErrorResponse(t, await review(c, request)));
      t.truthy(
        getErrorResponse(
          t,
          await review(a, { ...request, memberId: owner.user.id })
        )
      );
      t.truthy(
        getErrorResponse(
          t,
          await review(a, { ...request, memberId: crypto.randomUUID() })
        )
      );
      t.deepEqual(unwrapResponse(t, await review(a, note('old text'))), {
        error: 'stale',
      });
      const first = await pending();
      t.deepEqual(unwrapResponse(t, await apply(other, first)), {
        error: 'stale',
      });
      t.truthy(getErrorResponse(t, await apply(b, first)));
      t.deepEqual(
        unwrapResponse(
          t,
          await apply(a, { ...first, reviewedAt: first.reviewedAt - 121000 })
        ),
        { error: 'stale' }
      );
      await fixture.models.docUser.delete(workspaceId, docId, member.user.id);
      t.truthy(getErrorResponse(t, await apply(a, first)));
      t.deepEqual(await notices(), []);
      await grant(DocRole.Reader);
      const current = await pending();
      const applied = await Promise.all([apply(a, current), apply(a, current)]);
      const results = applied.map(x => unwrapResponse(t, x));
      t.is(
        results.filter(r => 'status' in r && r.status === 'inserted').length,
        1
      );
      t.is(results.filter(r => 'error' in r && r.error === 'stale').length, 1);
      const inbox = await notices();
      t.is(inbox.length, 1);
      t.is(inbox[0].id, request.requestId);
      t.deepEqual(inbox[0].body, {
        workspaceId,
        createdByUserId: owner.user.id,
        doc: { id: docId, blockId: 'part', mode: 'page', title: 'Today' },
      });
      const snapshot = unwrapResponse(t, await read(a));
      if ('error' in snapshot) throw new Error(snapshot.error);
      const remote = new Doc();
      applyUpdate(remote, Buffer.from(snapshot.current!, 'base64'));
      const text = remote
        .getMap<YMap<unknown>>('blocks')
        .get('part')!
        .get('prop:text') as YText;
      const delta = text.toDelta();
      t.is(text.toString(), 'new  words');
      t.is(delta.length, 3);
      t.deepEqual(delta[1], {
        insert: ' ',
        attributes: {
          mention: { member: member.user.id, notification: inbox[0].id },
        },
      });
      t.is(remote.getText('ext-text:test').toString(), 'first second');
      t.is(remote.getMap('ext:items').get('n'), 2);
      const replace = { member: member.user.id, notification: inbox[0].id };
      const change = (offset: number, expected = replace): MentionRequest => ({
        ...note(),
        memberId: owner.user.id,
        draft: {
          kind: 'note',
          blockId: 'part',
          offset,
          text: text.toString(),
          mode: 'page',
          replace: expected,
        },
      });
      // A reader cannot redirect a notification. A space without an object
      // and the right person with a different old notice both fail closed.
      t.truthy(getErrorResponse(t, await review(b, change(4))));
      await grant(DocRole.Editor);
      for (const invalid of [
        change(3),
        change(4, { ...replace, notification: crypto.randomUUID() }),
      ]) {
        t.deepEqual(unwrapResponse(t, await review(b, invalid)), {
          error: 'stale',
        });
      }
      const expected = change(4);
      const reviewed = unwrapResponse(t, await review(b, expected));
      if ('error' in reviewed) throw new Error(reviewed.error);
      t.is(reviewed.review.replaced?.id, member.user.id);
      t.is(reviewed.review.recipient.id, owner.user.id);
      const substituted = {
        ...reviewed.review,
        replaced: reviewed.review.recipient,
      };
      t.deepEqual(unwrapResponse(t, await apply(b, substituted)), {
        error: 'stale',
      });
      const updated = unwrapResponse(t, await apply(b, reviewed.review));
      if ('error' in updated) throw new Error(updated.error);
      t.is(updated.status, 'updated');
      t.deepEqual(unwrapResponse(t, await apply(b, reviewed.review)), {
        error: 'stale',
      });
      const latest = unwrapResponse(t, await read(a));
      if ('error' in latest) throw new Error(latest.error);
      applyUpdate(remote, Buffer.from(latest.current!, 'base64'));
      t.deepEqual(text.toDelta(), [
        { insert: 'new ' },
        {
          insert: ' ',
          attributes: {
            mention: {
              member: owner.user.id,
              notification: expected.requestId,
            },
          },
        },
        { insert: 'words' },
      ]);
      t.is((await notices()).length, 1);
      t.is(
        await db.notification.count({
          where: { userId: owner.user.id, type: 'Mention' },
        }),
        1
      );
    }
  );

test('native mentions preserve rich runs and refuse stale notes and drafts after an edit on a second device', async t => {
  const fixture = await historyFixture(t);
  const {
    a,
    b,
    other,
    owner,
    member,
    workspaceId,
    docId,
    grant,
    body,
    content,
    db,
    read,
  } = fixture;
  const { note, review, apply, post } = mentionRequests(fixture);
  await grant(DocRole.Editor);
  const base = { spaceType: 'workspace', spaceId: workspaceId };
  const doc = { ...base, docId };
  unwrapResponse(
    t,
    await emitWithAck(other, 'space:join-batch', {
      spaces: [base, doc],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    })
  );
  const first = unwrapResponse(t, await review(a, note()));
  const reply = unwrapResponse(t, await review(a, post()));
  if ('error' in first || 'error' in reply) throw new Error('Review failed');
  const vector = encodeStateVector(body);
  content.delete(0, content.length);
  const left = 'آزمایش 🌱 ';
  const right = 'پایان';
  const marks = { bold: true, link: 'https://example.test/a' };
  content.insert(0, left + right, marks);
  unwrapResponse(
    t,
    await emitWithAck(other, 'space:push-doc-update', {
      ...doc,
      intent: 'update',
      update: Buffer.from(encodeStateAsUpdate(body, vector)).toString('base64'),
    })
  );
  for (const expired of [first.review, reply.review])
    t.deepEqual(unwrapResponse(t, await apply(a, expired)), { error: 'stale' });
  t.is(await db.comment.count({ where: { workspaceId, docId } }), 0);
  t.is(
    await db.notification.count({
      where: {
        userId: member.user.id,
        type: { in: ['Mention', 'CommentMention'] },
      },
    }),
    0
  );
  const request = {
    ...note(left + right, left.length),
    memberId: owner.user.id,
  };
  const result = unwrapResponse(t, await review(b, request));
  if ('error' in result) throw new Error(result.error);
  const saved = unwrapResponse(t, await apply(b, result.review));
  if ('error' in saved) throw new Error(saved.error);
  t.is(saved.status, 'inserted');
  const snapshot = unwrapResponse(t, await read(a));
  if ('error' in snapshot) throw new Error(snapshot.error);
  const remote = new Doc();
  applyUpdate(remote, Buffer.from(snapshot.current!, 'base64'));
  const text = remote
    .getMap<YMap<unknown>>('blocks')
    .get('part')!
    .get('prop:text') as YText;
  t.deepEqual(text.toDelta(), [
    { insert: left, attributes: marks },
    {
      insert: ' ',
      attributes: {
        mention: { member: owner.user.id, notification: request.requestId },
      },
    },
    { insert: right, attributes: marks },
  ]);
  const formatted = encodeStateVector(remote);
  const markerStyle = { italic: true, 'unknown-mark': { kind: 'retained' } };
  text.format(left.length, 1, markerStyle);
  unwrapResponse(
    t,
    await emitWithAck(other, 'space:push-doc-update', {
      ...doc,
      intent: 'update',
      update: Buffer.from(encodeStateAsUpdate(remote, formatted)).toString(
        'base64'
      ),
    })
  );
  const replacement: MentionRequest = {
    ...note(),
    draft: {
      kind: 'note',
      mode: 'page',
      blockId: 'part',
      text: text.toString(),
      offset: left.length,
      replace: { member: owner.user.id, notification: request.requestId },
    },
  };
  const reviewed = unwrapResponse(t, await review(a, replacement));
  if ('error' in reviewed) throw new Error(reviewed.error);
  const updated = unwrapResponse(t, await apply(a, reviewed.review));
  if ('error' in updated) throw new Error(updated.error);
  t.is(updated.status, 'updated');
  const next = unwrapResponse(t, await read(a));
  if ('error' in next) throw new Error(next.error);
  applyUpdate(remote, Buffer.from(next.current!, 'base64'));
  t.deepEqual(text.toDelta(), [
    { insert: left, attributes: marks },
    {
      insert: ' ',
      attributes: {
        ...markerStyle,
        mention: {
          member: member.user.id,
          notification: replacement.requestId,
        },
      },
    },
    { insert: right, attributes: marks },
  ]);
});

test('native mentions remove addresses from recipients and thread author names', async t => {
  const fixture = await historyFixture(t);
  const { a, b, owner, member, db, grant } = fixture;
  const { review, apply, post } = mentionRequests(fixture);
  await grant(DocRole.Commenter);
  await db.user.update({
    where: { id: member.user.id },
    data: { name: '  لیلا@private.example  ' },
  });
  await db.user.update({
    where: { id: owner.user.id },
    data: { name: '\uFEFF@private.example\u00A0' },
  });
  const first = unwrapResponse(t, await review(a, post()));
  if ('error' in first) throw new Error(first.error);
  t.is(first.review.recipient.name, 'لیلا');
  const saved = unwrapResponse(t, await apply(a, first.review));
  if ('error' in saved || saved.status !== 'posted')
    throw new Error('Post failed');
  const second = unwrapResponse(
    t,
    await review(b, post(saved.id, owner.user.id))
  );
  if ('error' in second) throw new Error(second.error);
  t.is(second.review.recipient.name, owner.user.id);
  t.is(second.review.thread?.author.name, owner.user.id);
  t.false(JSON.stringify(second).includes('private.example'));
});

test('native mentions in root comments and replies enforce access and exactly one native notice', async t => {
  const fixture = await historyFixture(t);
  const { a, b, c, member, owner, grant, db, docId, workspaceId, models } =
    fixture;
  const { review, apply, post } = mentionRequests(fixture);
  const request = post();
  t.truthy(getErrorResponse(t, await review(c, request)));
  t.truthy(getErrorResponse(t, await review(b, post(null, owner.user.id))));
  t.truthy(
    getErrorResponse(
      t,
      await review(a, { ...request, memberId: crypto.randomUUID() })
    )
  );
  const response = unwrapResponse(t, await review(a, request));
  if ('error' in response) throw new Error(response.error);
  const { review: approved } = response;
  t.is(approved.recipient.id, member.user.id);
  t.is(approved.thread, null);
  t.false(JSON.stringify(approved).includes(member.user.email));
  const result = unwrapResponse(t, await apply(a, approved));
  if ('error' in result || result.status !== 'posted')
    throw new Error('Expected posted comment');
  t.is(result.id, request.requestId);
  t.is(result.threadId, result.id);
  t.deepEqual(unwrapResponse(t, await apply(a, approved)), { error: 'stale' });
  t.is(await db.comment.count({ where: { workspaceId, docId } }), 1);
  const count = (userId: string) =>
    db.notification.count({ where: { userId, type: 'CommentMention' } });
  t.is(await count(member.user.id), 1);
  await grant(DocRole.Commenter);
  const draft = post(result.id, owner.user.id);
  const reply = unwrapResponse(t, await review(b, draft));
  if ('error' in reply) throw new Error(reply.error);
  t.is(reply.review.thread?.author.id, owner.user.id);
  t.deepEqual(reply.review.others, []);
  const done = unwrapResponse(t, await apply(b, reply.review));
  if ('error' in done || done.status !== 'posted')
    throw new Error('Expected posted reply');
  t.is(done.threadId, result.id);
  t.is(done.id, draft.requestId);
  t.is(await count(owner.user.id), 1);
  t.is(
    await db.notification.count({
      where: { userId: owner.user.id, type: 'Comment' },
    }),
    0
  );
  const pending = unwrapResponse(
    t,
    await review(b, post(result.id, owner.user.id))
  );
  if ('error' in pending) throw new Error(pending.error);
  await models.docUser.set(workspaceId, docId, member.user.id, DocRole.Reader);
  t.truthy(getErrorResponse(t, await apply(b, pending.review)));
  t.is(await db.reply.count({ where: { workspaceId, docId } }), 1);
  t.is(await count(owner.user.id), 1);
});

test('page history checks the reader and author, hides expired content and rejects stale restores', async t => {
  const {
    a,
    b,
    c,
    other,
    member,
    workspaceId,
    docId,
    query,
    read,
    prepare,
    apply,
    review,
    db,
    grant,
    ticket,
    earlier,
    store,
    models,
  } = await historyFixture(t);
  const first = unwrapResponse(t, await query(b));
  if ('error' in first) throw new Error(first.error);
  t.is(first.items.length, 1);
  t.true(first.more);
  t.is(first.items[0].timestamp, ticket);
  t.is(first.items[0].author?.id, member.user.id);
  t.false(JSON.stringify(first).includes(member.user.email));
  const next = unwrapResponse(t, await query(a, ticket));
  if ('error' in next) throw new Error(next.error);
  t.is(next.items[0].timestamp, ticket - 1);
  t.false(next.more);
  t.deepEqual(unwrapResponse(t, await read(a, ticket - 2)), {
    error: 'not_found',
  });
  t.truthy(getErrorResponse(t, await query(a, undefined, 51)));
  t.truthy(getErrorResponse(t, await query(c)));
  t.truthy(getErrorResponse(t, await read(c)));
  t.truthy(getErrorResponse(t, await prepare(b)));
  const content = unwrapResponse(t, await read(b));
  if ('error' in content) throw new Error(content.error);
  t.is(content.snapshot, earlier.toString('base64'));
  t.truthy(content.current);
  const watch = unwrapResponse(t, await read(a, ticket, 'check'));
  if ('error' in watch) throw new Error(watch.error);
  t.is(watch.current, null);
  t.is(watch.snapshot, null);
  const decision = await review(a);
  t.deepEqual(unwrapResponse(t, await apply(other, decision)), {
    error: 'stale',
  });
  t.truthy(getErrorResponse(t, await apply(b, decision)));
  t.deepEqual(
    unwrapResponse(
      t,
      await apply(a, { ...decision, reviewedAt: decision.reviewedAt - 121000 })
    ),
    { error: 'stale' }
  );
  t.deepEqual(
    unwrapResponse(t, await apply(a, { ...decision, title: 'other' })),
    { error: 'stale' }
  );
  t.deepEqual(
    unwrapResponse(
      t,
      await apply(a, {
        ...decision,
        selected: { ...decision.selected, timestamp: ticket - 1 },
      })
    ),
    { error: 'stale' }
  );
  const where = { workspaceId, id: docId, timestamp: new Date(ticket) };
  await db.snapshotHistory.deleteMany({ where });
  await store(ticket, earlier);
  t.deepEqual(unwrapResponse(t, await apply(a, decision)), { error: 'stale' });
  await grant(DocRole.Editor);
  const editor = await review(b);
  await grant(DocRole.Reader);
  t.truthy(getErrorResponse(t, await apply(b, editor)));
  t.is(
    await db.snapshotHistory.count({ where: { workspaceId, id: docId } }),
    3
  );
  const wrong = new Doc();
  wrong.getText('else').insert(0, 'foreign');
  await store(ticket - 3, Buffer.from(encodeStateAsUpdate(wrong)));
  t.deepEqual(unwrapResponse(t, await prepare(a, ticket - 3)), {
    error: 'unavailable',
  });
  await models.workspaceUser.delete(workspaceId, member.user.id);
  t.truthy(getErrorResponse(t, await read(b)));
  const after = unwrapResponse(t, await query(a));
  if ('error' in after) throw new Error(after.error);
  t.is(after.items[0].author, null);
});

test('page history refuses malformed and oversized content, changes to sharing and Trash', async t => {
  const {
    a,
    workspaceId,
    docId,
    query,
    read,
    review,
    prepare,
    apply,
    ticket,
    store,
    models,
  } = await historyFixture(t);
  await store(ticket - 3, Buffer.alloc(8 * 1024 * 1024 + 1));
  await store(ticket - 4, Buffer.from([1, 2]));
  t.deepEqual(unwrapResponse(t, await read(a, ticket - 3)), { error: 'limit' });
  t.deepEqual(unwrapResponse(t, await prepare(a, ticket - 3)), {
    error: 'limit',
  });
  t.deepEqual(unwrapResponse(t, await read(a, ticket - 4)), {
    error: 'unavailable',
  });
  const first = await review(a);
  t.false(first.published);
  await models.doc.publish(workspaceId, docId);
  t.deepEqual(unwrapResponse(t, await apply(a, first)), { error: 'stale' });
  const published = await review(a);
  t.true(published.published);
  const base = { spaceType: 'workspace', spaceId: workspaceId };
  unwrapResponse(
    t,
    await emitWithAck(a, 'space:join-batch', {
      spaces: [base],
      protocolVersion: 2,
      clientVersion: '0.27.5',
    })
  );
  unwrapResponse(
    t,
    await emitWithAck(a, 'space:doc-lifecycle', {
      ...base,
      docId,
      lifecycle: 'trash',
    })
  );
  t.deepEqual(unwrapResponse(t, await query(a)), { error: 'stale' });
  t.deepEqual(unwrapResponse(t, await read(a)), { error: 'stale' });
  t.deepEqual(unwrapResponse(t, await prepare(a)), { error: 'stale' });
  t.deepEqual(unwrapResponse(t, await apply(a, published)), { error: 'stale' });
});

test('page history refuses a combined update beyond the comparison limit before changing history', async t => {
  const { a, prepare, apply, workspaceId, docId, db } = await historyFixture(
    t,
    false,
    4
  );
  const review = unwrapResponse(t, await prepare(a));
  const result =
    'error' in review
      ? review
      : unwrapResponse(t, await apply(a, review.review));
  t.deepEqual(result, { error: 'limit' });
  t.is(
    await db.snapshotHistory.count({ where: { workspaceId, id: docId } }),
    3
  );
  t.is(await db.update.count({ where: { workspaceId, id: docId } }), 0);
});

test('page history preserves a readable archive when a second restore would exceed the update limit', async t => {
  const { a, prepare, apply, review, read, workspaceId, docId, db } =
    await historyFixture(t, false, 3);
  const first = unwrapResponse(t, await apply(a, await review(a)));
  if ('error' in first) throw new Error(first.error);
  const state = unwrapResponse(t, await read(a, first.archivedAt));
  if ('error' in state) throw new Error(state.error);
  const length = (snapshot: string | null, letter: string) => {
    const doc = new Doc();
    applyUpdate(doc, Buffer.from(snapshot ?? '', 'base64'));
    const text = doc.getMap('blocks').toJSON().part['prop:text'];
    t.is(text[0], letter);
    t.is(text.length, 3 * 1024 * 1024);
    doc.destroy();
  };
  length(state.snapshot, 'B');
  length(state.current, 'A');
  t.deepEqual(unwrapResponse(t, await prepare(a, first.archivedAt)), {
    error: 'limit',
  });
  t.is(
    await db.snapshotHistory.count({ where: { workspaceId, id: docId } }),
    4
  );
  t.is(await db.update.count({ where: { workspaceId, id: docId } }), 1);
});

test('page history cleanup skips an expired backup while a restore is extending its lifetime', async t => {
  const { workspaceId, docId, ticket, db } = await historyFixture(t);
  const runtime = app.get(BackendRuntimeProvider);
  const where = { workspaceId, id: docId, timestamp: new Date(ticket - 2) };
  let cleanup: Promise<unknown> | undefined;
  const waited = await db.$transaction(async tx => {
    await tx.snapshotHistory.updateMany({
      where,
      data: { expiredAt: new Date(Date.now() + 3600000) },
    });
    cleanup = runtime.cleanupExpiredSnapshotHistories(100);
    return await Promise.race([
      cleanup.then(() => false),
      new Promise<true>(resolve => setTimeout(() => resolve(true), 1000)),
    ]);
  });
  await cleanup;
  t.false(waited);
  t.is(await db.snapshotHistory.count({ where }), 1);
});

test('page history rolls back the backup if the write fails and serializes simultaneous restores', async t => {
  const { a, other, workspaceId, docId, review, apply, read, db } =
    await historyFixture(t);
  const decision = await review(a);
  const concurrent = await review(other);
  const count = () =>
    db.snapshotHistory.count({ where: { workspaceId, id: docId } });
  const before = unwrapResponse(t, await read(a));
  // This suite owns a disposable database. Reject only writes for this fixture.
  await db.$executeRaw`ALTER TABLE updates ADD CONSTRAINT reject_history_fixture CHECK (guid <> 'note-history') NOT VALID`;
  try {
    t.truthy(getErrorResponse(t, await apply(a, decision)));
    t.is(await count(), 3);
    t.deepEqual(unwrapResponse(t, await read(a)), before);
  } finally {
    await db.$executeRaw`ALTER TABLE updates DROP CONSTRAINT reject_history_fixture`;
  }
  const both = await Promise.all([
    apply(a, decision),
    apply(other, concurrent),
  ]);
  const results = both.map(res => unwrapResponse(t, res));
  t.is(results.filter(res => 'archivedAt' in res).length, 1);
  t.deepEqual(
    results.filter(res => 'error' in res),
    [{ error: 'stale' }]
  );
  t.is(await count(), 4);
});

for (const shared of [false, true])
  test(
    'page history archives a concurrent edit and restores one revision atomically on protocol ' +
      (shared ? '1' : '2'),
    async t => {
      const {
        a,
        other,
        owner,
        workspaceId,
        docId,
        read,
        apply,
        review,
        prepare,
        body,
        content,
        db,
        ticket,
        earlier,
      } = await historyFixture(t, shared);
      const base = { spaceType: 'workspace', spaceId: workspaceId };
      const doc = { ...base, docId };
      const spaces = [
        base,
        doc,
        ...(shared ? [{ ...base, docId: workspaceId }] : []),
      ];
      for (const client of [a, other])
        unwrapResponse(
          t,
          await emitWithAck(client, 'space:join-batch', {
            spaces,
            protocolVersion: shared ? 1 : 2,
            clientVersion: '0.27.5',
          })
        );
      const decision = await review(a);
      const vector = encodeStateVector(body);
      content.insert(0, 'concurrent ');
      unwrapResponse(
        t,
        await emitWithAck(other, 'space:push-doc-update', {
          ...doc,
          intent: 'update',
          update: Buffer.from(encodeStateAsUpdate(body, vector)).toString(
            'base64'
          ),
        })
      );
      t.deepEqual(unwrapResponse(t, await apply(a, decision)), {
        error: 'stale',
      });
      t.is(
        await db.snapshotHistory.count({ where: { workspaceId, id: docId } }),
        3
      );
      const current = await review(a);
      const push = waitForEvent<{ docId: string }>(
        other,
        'space:broadcast-doc-updates',
        event => event.docId === docId
      );
      const result = unwrapResponse(t, await apply(a, current));
      if ('error' in result) throw new Error(result.error);
      t.is(result.timestamp, ticket);
      await push;
      t.deepEqual(unwrapResponse(t, await apply(a, current)), {
        error: 'stale',
      });
      const load = (blob: string) => {
        const row = new Doc();
        applyUpdate(row, Buffer.from(blob, 'base64'));
        return row;
      };
      const restored = unwrapResponse(t, await read(other, result.archivedAt));
      if ('error' in restored) throw new Error(restored.error);
      t.is(restored.selected.author?.id, owner.user.id);
      const quota = await app
        .get(BackendRuntimeProvider)
        .getWorkspaceQuotaStateV1(workspaceId);
      t.true(
        Math.abs(
          restored.selected.expiresAt -
            Date.now() -
            quota.historyPeriodSeconds * 1000
        ) < 30000
      );
      const archive = load(restored.snapshot!);
      const after = load(restored.current!);
      t.is(
        archive.getMap('blocks').toJSON().part['prop:text'],
        'concurrent new words'
      );
      t.is(after.getMap('blocks').toJSON().root['prop:title'], 'عنوان قدیمی');
      t.is(after.getMap('blocks').toJSON().part['prop:text'], 'Hello');
      t.is(after.getMap('ext:items').get('n'), 1);
      t.is(after.getText('ext-text:test').toString(), 'first');
      const original = unwrapResponse(t, await read(a, ticket));
      if ('error' in original) throw new Error(original.error);
      t.is(original.snapshot, earlier.toString('base64'));
      if (shared) {
        const root = unwrapResponse(
          t,
          await emitWithAck<{ missing: string }>(other, 'space:load-doc', {
            ...base,
            docId: workspaceId,
          })
        );
        t.deepEqual(load(root.missing).getMap('meta').toJSON().pages, [
          { id: docId, title: 'عنوان قدیمی', tags: ['keep'] },
          { id: 'other', title: 'Keep', tags: ['keep'] },
        ]);
      }
      const undoReview = unwrapResponse(t, await prepare(a, result.archivedAt));
      if ('error' in undoReview) throw new Error(undoReview.error);
      t.is(undoReview.review.title, 'Today');
      const undone = unwrapResponse(t, await apply(a, undoReview.review));
      t.false('error' in undone);
      const again = unwrapResponse(t, await read(a, ticket));
      if ('error' in again) throw new Error(again.error);
      t.is(
        load(again.current!).getMap('blocks').toJSON().part['prop:text'],
        'concurrent new words'
      );
    }
  );

// The conditional profile admits either initial phase so the same missing
// estimate can be exercised on both record creation and existing-row edits.
type RuleProfile = boolean | 'conditional';

export async function recordFixture(
  t: ExecutionContext,
  files = false,
  rules: RuleProfile = false,
  tree = false,
  edges = false
) {
  const { a, b, c, other, owner, member, workspaceId, models, db } =
    await historyFixture(t);
  const scope = {
    protocol: 1,
    workspaceId,
    accountId: owner.user.id,
    extensionId: 'org.example.records',
    packageVersion: '1.2.3',
    packageDigest: 'sha256:' + '1'.repeat(64),
  };
  const schema = {
    type: 'entry',
    version: 1,
    sequence: true,
    ...(tree ? { hierarchy: { parent: 'up', order: 'rank' } } : {}),
    ...(edges
      ? {
          relationships: [
            {
              key: 'owns',
              from: 'record',
              fromType: 'entry',
              to: 'record',
              toType: 'entry',
              cardinality: 'one-to-many',
            },
            {
              key: 'mentions',
              from: 'record',
              fromType: 'entry',
              to: 'note',
              cardinality: 'many-to-many',
            },
          ],
        }
      : {}),
    fields: [
      { key: 'code', kind: 'text', required: true, unique: true },
      ...(tree
        ? [
            { key: 'up', kind: 'reference', targetType: 'entry' },
            { key: 'rank', kind: 'number', required: true },
          ]
        : []),
      {
        key: 'phase',
        kind: 'choice',
        options: ['a', 'b'],
        ...(rules ? { required: true } : {}),
      },
      ...(rules
        ? [
            { key: 'related', kind: 'reference', targetType: 'entry' },
            {
              key: 'privateLink',
              kind: 'reference',
              targetType: 'entry',
              read: 'admin',
              write: 'admin',
            },
            { key: 'due', kind: 'date' },
            { key: 'labels', kind: 'choices', options: ['a', 'b'] },
          ]
        : []),
      { key: 'estimate', kind: 'duration' },
      { key: 'private', kind: 'text', read: 'admin', write: 'admin' },
      ...(files
        ? [
            { key: 'asset', kind: 'attachment' },
            {
              key: 'hidden',
              kind: 'attachment',
              read: 'admin',
              write: 'admin',
            },
          ]
        : []),
    ],
    ...(rules
      ? {
          checks: {
            version: 1,
            rules: [
              {
                kind: 'transition',
                field: 'phase',
                initial: rules === 'conditional' ? ['a', 'b'] : ['a'],
                edges: [{ from: 'a', to: 'b', role: 'admin' }],
              },
              {
                kind: 'requiredIf',
                field: 'estimate',
                when: 'phase',
                equals: 'b',
              },
              {
                kind: 'related',
                field: 'related',
                targetField: 'phase',
                oneOf: ['a'],
              },
            ],
          },
        }
      : {}),
  };
  const privateSchema = {
    ...schema,
    ...(tree ? { hierarchy: undefined } : {}),
    ...(edges ? { relationships: undefined } : {}),
    type: 'private',
    read: 'admin',
    write: 'admin',
  };
  const policy = {
    enabled: true,
    roles: [
      {
        key: 'owner',
        actions: [
          'view',
          'create',
          'change',
          'delete',
          'approve',
          'export',
          'administer',
          'notify',
          'share',
          'automate',
          'history',
        ],
      },
      { key: 'author', actions: ['view', 'create', 'change', 'history'] },
      { key: 'reader', actions: ['view'] },
    ],
    bindings: [
      { native: 'admin', role: 'owner' },
      { native: 'editor', role: 'author' },
      { native: 'viewer', role: 'reader' },
    ],
    restrictions: [],
  };
  const identity = (client: SocketIOClient) => ({
    ...scope,
    ...(client === b ? { accountId: member.user.id } : {}),
  });
  const access = (
    client: SocketIOClient,
    task: unknown,
    overrides: object = {}
  ) =>
    realtimeRequest(client, 'workspace.records.access', {
      ...identity(client),
      ...overrides,
      task,
    });
  const check = async (
    client: SocketIOClient,
    task: unknown,
    overrides: object = {}
  ) => unwrapResponse(t, await access(client, task, overrides)).result;
  const approve = (expected: string | null, changes: object = {}) => ({
    action: 'authorize',
    definitions: [schema, privateSchema],
    policy,
    expected,
    ...changes,
  });
  const connect = { action: 'connect', schema };
  const lease = async (
    client: SocketIOClient,
    overrides: { type?: string; extensionId?: string } = {}
  ) => {
    const result = await check(
      client,
      overrides.type === 'private'
        ? { ...connect, schema: privateSchema }
        : connect,
      overrides.extensionId ? { extensionId: overrides.extensionId } : {}
    );
    if (result.status !== 'connected')
      throw new Error(
        'Cannot open structured records ' + JSON.stringify(result)
      );
    return result.authority;
  };
  const send = (
    client: SocketIOClient,
    authority: unknown,
    task: unknown,
    overrides: object = {}
  ) =>
    realtimeRequest(client, 'workspace.records', {
      ...identity(client),
      type: 'entry',
      version: 1,
      ...overrides,
      authority,
      task,
    });
  const use = async (
    client: SocketIOClient,
    authority: unknown,
    task: unknown,
    overrides: object = {}
  ) => {
    const reply = unwrapResponse(
      t,
      await send(client, authority, task, overrides)
    );
    t.is(reply.workspaceId, workspaceId);
    t.is(reply.accountId, client === b ? member.user.id : owner.user.id);
    return reply.result;
  };
  const run = async (
    client: SocketIOClient,
    task: unknown,
    overrides: { type?: string; extensionId?: string; version?: number } = {}
  ) => use(client, await lease(client, overrides), task, overrides);
  const changes = async (
    client: SocketIOClient,
    spec: object = {},
    head = false
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.history', {
        ...identity(client),
        type: 'entry',
        version: 1,
        authority: await lease(client),
        task: head ? { action: 'head' } : { action: 'history', spec },
      })
    ).result;
  const remove = async (
    client: SocketIOClient,
    id: string,
    expected: string,
    review?: unknown
  ) => {
    const common = {
      ...identity(client),
      type: 'entry',
      version: 1,
      authority: await lease(client),
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.remove.apply', {
            ...common,
            task: { action: 'remove', id, expected },
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.remove', {
            ...common,
            task: { action: 'remove-plan', id, expected },
          })
        ).result;
  };
  const transaction = async (
    client: SocketIOClient,
    task: object,
    review?: unknown
  ) => {
    const input = {
      ...identity(client),
      type: 'entry',
      version: 1,
      authority: await lease(client),
      task,
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.commit.apply', {
            ...input,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.commit', input)
        ).result;
  };
  const query = async (
    client: SocketIOClient,
    spec: object = {},
    action = 'query'
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.query', {
        ...identity(client),
        type: 'entry',
        version: 1,
        authority: await lease(client),
        task: { action, spec },
      })
    ).result;
  const file = async (client: SocketIOClient, task: object) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.file', {
        ...identity(client),
        type: 'entry',
        version: 1,
        authority: await lease(client),
        task,
      })
    ).result;
  const prepare = { action: 'prepare', schema };
  const save = (id: string, values: object, expected?: string) => ({
    action: 'save',
    patch: { id, values, expected },
  });
  const enroll = async (
    expected: string | null = null,
    changes: object = {},
    overrides: object = {}
  ) => {
    const task = approve(expected, changes);
    const prepared = await check(a, task, overrides);
    if (prepared.status !== 'review')
      throw new Error('Review refused ' + JSON.stringify(prepared));
    const answer = unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.records.apply', {
        request: { ...identity(a), ...overrides, task },
        review: prepared.review,
      })
    ).result;
    if (answer.status !== 'policy' || !answer.current)
      throw new Error('No enrollment ' + JSON.stringify(answer));
    return answer.current;
  };
  return {
    a,
    b,
    c,
    other,
    owner,
    member,
    workspaceId,
    models,
    db,
    scope,
    schema,
    privateSchema,
    policy,
    query,
    changes,
    remove,
    transaction,
    edgePlan: async (change: object) =>
      unwrapResponse(
        t,
        await realtimeRequest(a, 'workspace.records.edges', {
          ...scope,
          type: 'entry',
          version: 1,
          authority: await lease(a),
          task: { action: 'plan', changes: [change] },
        })
      ).result,
    file,
    access,
    check,
    approve,
    connect,
    lease,
    send,
    use,
    run,
    prepare,
    save,
    enroll,
  };
}

registerAuthorizationCases(approvalFixture, jobFixture, deliveryFixture);
registerCapacityCases(recordFixture, jobFixture);
registerRecordQueryCases(recordFixture, jobFixture);
registerRecordClientCases(recordFixture);
registerScopeAdminCases(recordFixture, realtimeRequest, jobFixture);
registerScopeCases(recordFixture);
registerRuntimeCases(recordFixture, approvalFixture, jobFixture);
registerMixedCases(recordFixture);
registerExpandedCases(
  recordFixture,
  realtimeRequest,
  jobFixture,
  checkpointFixture
);

test('structured records enforce the stored schema and serialize concurrent clients', async t => {
  const {
    a,
    b,
    c,
    other,
    owner,
    member,
    workspaceId,
    models,
    check,
    access,
    lease,
    send,
    connect,
    prepare,
    schema,
    run,
    save,
    enroll,
  } = await recordFixture(t);
  await enroll();
  t.deepEqual(await Promise.all([run(a, prepare), run(other, prepare)]), [
    { status: 'ready' },
    { status: 'ready' },
  ]);
  t.deepEqual(await run(b, prepare), {
    status: 'error',
    code: 'permission_denied',
  });
  t.deepEqual(
    await run(a, { ...prepare, schema: { ...schema, sequence: false } }),
    { status: 'error', code: 'version' }
  );
  t.truthy(
    getErrorResponse(
      t,
      await send(a, await lease(a), prepare, { type: 'another' })
    )
  );
  t.truthy(
    getErrorResponse(t, await access(b, connect, { accountId: owner.user.id }))
  );
  t.truthy(getErrorResponse(t, await access(c, connect)));
  const id = randomUUID(),
    second = randomUUID();
  const invalid = await run(a, save(id, { estimate: -1, phase: 'closed' }));
  t.deepEqual(invalid, {
    status: 'invalid',
    issues: [
      { field: 'estimate', code: 'type' },
      { field: 'phase', code: 'choice' },
      { field: 'code', code: 'required' },
    ],
  });
  const [left, right] = await Promise.all([
    run(a, save(id, { code: 'کد', private: 'owner' })),
    run(other, save(second, { code: 'کد', private: 'owner' })),
  ]);
  const first = left.status === 'ok' ? left : right;
  if (first.status !== 'ok')
    throw new Error('Neither concurrent update succeeded');
  t.is(first.record.sequence, 1);
  t.deepEqual(left.status === 'ok' ? right : left, {
    status: 'invalid',
    issues: [{ field: 'code', code: 'duplicate' }],
  });
  const get = { action: 'get', id: first.record.id };
  t.deepEqual(await run(a, get), first);
  const view = await run(b, get);
  if (view.status !== 'ok') throw new Error('Member cannot read records');
  t.deepEqual(view.record.values, { code: 'کد' });
  t.deepEqual(
    await run(b, save(get.id, { private: 'changed' }, view.record.version)),
    { status: 'error', code: 'permission_denied' }
  );
  const noop = await run(b, save(get.id, { code: 'کد' }, view.record.version));
  t.deepEqual(noop, view);
  const changed = await run(
    b,
    save(get.id, { phase: 'a' }, view.record.version)
  );
  if (changed.status !== 'ok')
    throw new Error('Member cannot edit authorized fields');
  t.deepEqual(changed.record.values, { code: 'کد', phase: 'a' });
  const saved = await run(a, get);
  if (saved.status !== 'ok') throw new Error('Lost row');
  t.deepEqual(saved.record.values, {
    code: 'کد',
    phase: 'a',
    private: 'owner',
  });
  t.deepEqual(
    await run(other, save(get.id, { phase: 'b' }, view.record.version)),
    { status: 'error', code: 'stale' }
  );
  const parallel = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      run(i % 2 ? a : other, save(randomUUID(), { code: 'unique-' + i }))
    )
  );
  t.deepEqual(
    parallel
      .map(item => (item.status === 'ok' ? item.record.sequence : 0))
      .sort((l, r) => (l ?? 0) - (r ?? 0)),
    [2, 3, 4, 5, 6, 7]
  );
  const isolated = { extensionId: 'org.example.another' };
  t.deepEqual(await check(a, connect, isolated), {
    status: 'error',
    code: 'permission_denied',
  });
  await enroll(null, {}, isolated);
  t.deepEqual(await run(a, get, isolated), {
    status: 'error',
    code: 'not_found',
  });
  t.deepEqual(await run(a, prepare, isolated), { status: 'ready' });
  const again = await run(a, save(get.id, { code: 'کد' }), isolated);
  if (again.status !== 'ok') throw new Error('Unrelated namespace collided');
  t.is(again.record.sequence, 1);
  t.deepEqual(await run(a, get, { version: 2 }), {
    status: 'error',
    code: 'version',
  });
  const hidden = { type: 'private' };
  t.deepEqual(
    await run(
      a,
      {
        action: 'prepare',
        schema: { ...schema, ...hidden, read: 'admin', write: 'admin' },
      },
      hidden
    ),
    { status: 'ready' }
  );
  t.deepEqual(
    await check(b, {
      ...connect,
      schema: { ...schema, ...hidden, read: 'admin', write: 'admin' },
    }),
    {
      status: 'error',
      code: 'permission_denied',
    }
  );
  await models.workspaceUser.delete(workspaceId, member.user.id);
  t.truthy(getErrorResponse(t, await access(b, connect)));
});

test('structured records refuse partial export after a build drops a stored type', async t => {
  const { a, enroll, run, prepare, schema, privateSchema, query, save } =
    await recordFixture(t);
  const grant = await enroll();
  await run(a, prepare);
  await run(
    a,
    { action: 'prepare', schema: privateSchema },
    { type: 'private' }
  );
  const result = await run(a, save(randomUUID(), { code: 'retained' }), {
    type: 'private',
  });
  t.is(result.status, 'ok');
  t.is((await query(a, {}, 'export')).status, 'page');
  await enroll(grant.policyVersion, { definitions: [schema] });
  t.deepEqual(await query(a, {}, 'export'), {
    status: 'error',
    code: 'version',
  });
  t.is((await query(a)).status, 'page');
});

test('structured records bind each staged file to its owner, row and visible field', async t => {
  const { a, b, run, save, file, prepare, enroll, policy } =
    await recordFixture(t, true);
  const grant = await enroll();
  await run(a, prepare);
  const id = randomUUID();
  const bytes = Buffer.from('متن').toString('base64');
  const stage = {
    action: 'stage',
    field: 'asset',
    id,
    bytes,
    mime: 'text/plain',
  };
  const denial = { status: 'error', code: 'permission_denied' };
  t.deepEqual(await file(a, { ...stage, field: 'code' }), denial);
  t.deepEqual(await file(b, { ...stage, field: 'hidden' }), denial);
  const upload = async (field: string) => {
    const reply = await file(a, { ...stage, field });
    if (reply.status !== 'staged') throw new Error('Stage refused');
    return reply.file;
  };
  const asset = await upload('asset');
  const hidden = await upload('hidden');
  const read = { action: 'read', id, field: 'asset', file: asset };
  t.deepEqual(await file(a, read), { status: 'error', code: 'stale' });
  t.deepEqual(await run(b, save(id, { code: 'one', asset })), denial);
  t.deepEqual(await run(a, save(randomUUID(), { code: 'one', asset })), denial);
  t.deepEqual(await run(a, save(id, { code: 'one', asset: hidden })), denial);
  const published = await run(a, save(id, { code: 'one', asset, hidden }));
  if (published.status !== 'ok') throw new Error('Publish refused');
  const { record } = published;
  t.is(record.values.asset, asset);
  t.deepEqual(await file(b, read), {
    status: 'file',
    file: asset,
    mime: 'text/plain',
    bytes,
  });
  t.deepEqual(await file(b, { ...read, action: 'export' }), denial);
  t.deepEqual(
    await file(b, { ...read, field: 'hidden', file: hidden }),
    denial
  );
  const download = async (action = 'read') => {
    const result = await file(a, { ...read, action });
    if (result.status !== 'file') throw new Error('Download refused');
    return result.bytes;
  };
  t.is(await download('export'), bytes);
  const pending = await upload('asset');
  const next = await enroll(grant.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', field: 'asset', roles: ['owner'] }],
    },
  });
  t.not(next.policyVersion, grant.policyVersion);
  t.deepEqual(await file(b, read), denial);
  t.deepEqual(
    await run(a, save(id, { asset: pending }, record.version)),
    denial
  );
  t.is(await download(), bytes);
  const cleared = await run(a, save(id, { asset: null }, record.version));
  if (cleared.status !== 'ok') throw new Error('Clear refused');
  t.deepEqual(await file(a, read), { status: 'error', code: 'stale' });
  t.is(
    (await run(a, save(id, { asset }, cleared.record.version))).status,
    'ok'
  );
  t.is(await download(), bytes);
});

test('structured records bound a reviewed field comparison by the remaining role lifetime', async t => {
  const {
    a,
    b,
    enroll,
    lease,
    member,
    policy,
    prepare,
    run,
    save,
    send,
    workspaceId,
  } = await recordFixture(t);
  const duration = 60_000;
  await enroll(null, {
    policy: {
      ...policy,
      bindings: [
        { native: 'admin', role: 'owner' },
        {
          accountId: member.user.id,
          role: 'author',
          expiresAt: Date.now() + duration,
        },
      ],
    },
  });
  t.deepEqual(await run(a, prepare), { status: 'ready' });
  const id = randomUUID();
  await run(a, save(id, { code: 'timed' }));
  // A non-administrator with a time-limited grant can wait for the real
  // host's two invalidation streams before reading or reviewing an edit.
  for (const topic of [
    'workspace.access.changed',
    'workspace.records.policy.changed',
  ] as const) {
    unwrapResponse(
      t,
      await emitWithAck(b, 'realtime:subscribe', {
        topic,
        input: { workspaceId },
        clientVersion: '0.27.5',
      })
    );
  }
  const read = { action: 'get', id };
  const ordinary = unwrapResponse(t, await send(b, await lease(b), read));
  t.false('reviewMs' in ordinary);
  t.is(ordinary.result.status, 'ok');
  const target = unwrapResponse(
    t,
    await send(b, await lease(b), { ...read, reviewTarget: true })
  );
  t.true(
    typeof target.reviewMs === 'number' &&
      target.reviewMs > 0 &&
      target.reviewMs <= duration
  );
  t.deepEqual(target.result, ordinary.result);
  const scoped = unwrapResponse(
    t,
    await send(b, await lease(b), {
      ...read,
      writable: { operation: 'change', fields: ['phase'] },
    })
  );
  t.deepEqual(scoped.result, ordinary.result);
  t.true(
    typeof scoped.reviewMs === 'number' &&
      scoped.reviewMs > 0 &&
      scoped.reviewMs <= duration
  );
});

test('structured records require enrollment, native administration and a single-use connection-bound grant', async t => {
  const {
    a,
    b,
    other,
    check,
    approve,
    connect,
    policy,
    enroll,
    lease,
    run,
    use,
    prepare,
    save,
    owner,
    member,
    db,
    workspaceId,
  } = await recordFixture(t);
  const denied = { status: 'error', code: 'permission_denied' } as const;
  const inspect = { action: 'inspect' };
  t.deepEqual(await check(a, connect), denied);
  t.deepEqual(await check(b, inspect), denied);
  t.deepEqual(await check(b, approve(null)), denied);
  t.deepEqual(await check(a, inspect), { status: 'policy', current: null });
  const first = await enroll();
  t.is(first.approvedBy, owner.user.id);
  t.deepEqual(await check(a, inspect), { status: 'policy', current: first });
  t.deepEqual(await check(a, approve(null)), {
    status: 'error',
    code: 'stale',
  });
  for (const changed of [
    { packageVersion: '1.2.4' },
    { packageDigest: 'sha256:' + '2'.repeat(64) },
    { extensionId: 'org.example.other' },
  ])
    t.deepEqual(await check(a, connect, changed), denied);
  const token = await lease(a);
  t.deepEqual(await use(other, token, prepare), denied);
  t.deepEqual(await use(b, token, prepare), denied);
  t.deepEqual(
    await use(a, token, prepare, { extensionId: 'org.example.unapproved' }),
    denied
  );
  t.deepEqual(await use(a, token, prepare), { status: 'ready' });
  t.deepEqual(await use(a, token, prepare), denied);
  const row = randomUUID();
  await run(a, save(row, { code: 'only', phase: 'a', estimate: 7 }));
  const read = { action: 'get', id: row };
  const before = await run(b, read);
  if (before.status !== 'ok') throw new Error('test member cannot read');
  t.is(before.record.values.estimate, 7);
  const writable = (fields: string[], operation = 'change', id = row) => ({
    action: 'get',
    id,
    writable: { operation, fields },
  });
  t.deepEqual(await run(b, writable(['phase', 'estimate'])), before);
  t.deepEqual(await run(b, writable(['private'])), denied);
  t.deepEqual(await run(b, writable(['unknown'])), denied);
  t.is((await run(a, writable(['private']))).status, 'ok');
  const absent = randomUUID();
  t.deepEqual(await run(b, writable(['private'], 'create', absent)), denied);
  t.deepEqual(await run(b, writable(['code'], 'create', absent)), {
    status: 'error',
    code: 'not_found',
  });
  const pending = await lease(b);
  const next = await enroll(first.policyVersion, {
    policy: {
      ...policy,
      restrictions: [
        { type: 'entry', field: 'estimate', roles: ['owner'] },
        { type: 'entry', record: row, field: 'phase', roles: [] },
      ],
    },
  });
  t.deepEqual(
    await use(b, pending, save(row, { phase: 'b' }, before.record.version)),
    denied
  );
  const limited = await run(b, read);
  if (limited.status !== 'ok')
    throw new Error('limited projection unavailable');
  t.deepEqual(limited.record.values, { code: 'only' });
  t.deepEqual(await run(b, writable(['estimate'])), denied);
  t.deepEqual(await run(a, writable(['phase'])), denied);
  t.deepEqual(
    await run(b, save(row, { estimate: 8 }, limited.record.version)),
    denied
  );
  t.deepEqual(
    await run(a, save(row, { phase: 'b' }, limited.record.version)),
    denied
  );
  const sibling = randomUUID();
  await run(a, save(sibling, { code: 'another' }));
  const restricted = await enroll(next.policyVersion, {
    policy: {
      ...policy,
      restrictions: [
        { type: 'entry', record: row, roles: ['owner'] },
        { type: 'entry', record: row, field: 'phase', roles: ['author'] },
      ],
    },
  });
  t.deepEqual(await run(b, read), denied);
  const siblingView = await run(b, { action: 'get', id: sibling });
  if (siblingView.status !== 'ok')
    throw new Error('Expected an authorized row');
  t.false('sequence' in siblingView.record);
  t.deepEqual(await run(b, save(randomUUID(), { phase: 'a' })), denied);
  t.deepEqual(await run(b, save(randomUUID(), { code: 'only' })), denied);
  t.deepEqual(await run(b, save(randomUUID(), { code: 'different' })), denied);
  const hiddenRequired = await enroll(restricted.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', field: 'code', roles: ['owner'] }],
    },
  });
  t.deepEqual(await run(b, save(randomUUID(), { phase: 'a' })), denied);
  const expired = await enroll(hiddenRequired.policyVersion, {
    policy: {
      ...policy,
      bindings: [
        { native: 'admin', role: 'owner' },
        {
          accountId: member.user.id,
          role: 'reader',
          expiresAt: Date.now() - 1,
        },
      ],
    },
  });
  t.deepEqual(await check(b, connect), denied);
  const outstanding = await lease(a);
  await enroll(expired.policyVersion, {
    policy: { ...policy, enabled: false },
  });
  t.deepEqual(await use(a, outstanding, read), denied);
  t.deepEqual(await check(a, connect), denied);
  const [counts] = await db.$queryRaw<{ logs: bigint; rows: bigint }[]>`SELECT
    (SELECT count(*) FROM extension_access_audit WHERE workspace_id=${workspaceId}) AS logs,
    (SELECT count(*) FROM extension_records WHERE workspace_id=${workspaceId}) AS rows`;
  t.deepEqual(counts, { logs: 6n, rows: 2n });
});

test('structured records bind policy decisions to the original connection, native permission generation and exact definitions', async t => {
  const { a, other, workspaceId, scope, check, approve, db, policy } =
    await recordFixture(t);
  const task = approve(null);
  const prepare = async () => {
    const proposed = await check(a, task);
    if (proposed.status !== 'review') throw new Error('No review');
    return proposed.review;
  };
  const submit = async (
    client: SocketIOClient,
    review: unknown,
    changes: object = {}
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.apply', {
        request: { ...scope, task: { ...task, ...changes } },
        review,
      })
    ).result;
  const stale = { status: 'error', code: 'stale' } as const;
  const first = await prepare();
  t.deepEqual(await submit(other, first), stale);
  t.deepEqual(await submit(other, { ...first, connectionId: other.id }), stale);
  t.deepEqual(
    await submit(a, first, { policy: { ...policy, enabled: false } }),
    stale
  );
  t.deepEqual(await submit(a, first), stale);
  const second = await prepare();
  await db.$executeRaw`UPDATE workspace_sync_permission_generations SET generation=generation+1 WHERE workspace_id=${workspaceId}`;
  t.deepEqual(await submit(a, second), stale);
  t.deepEqual(await check(a, { action: 'inspect' }), {
    status: 'policy',
    current: null,
  });
  const fresh = await prepare();
  t.is((await submit(a, fresh)).status, 'policy');
  t.deepEqual(await submit(a, fresh), stale);
});

test('structured records count and group only readable matches and bind pages to selection and membership', async t => {
  const {
    a,
    b,
    other,
    query,
    enroll,
    prepare,
    run,
    policy,
    save,
    workspaceId,
    db,
  } = await recordFixture(t);
  const hidden = randomUUID(),
    partial = randomUUID();
  await enroll(null, {
    policy: {
      ...policy,
      restrictions: [
        { type: 'entry', record: hidden, roles: ['owner'] },
        { type: 'entry', record: partial, field: 'estimate', roles: ['owner'] },
      ],
    },
  });
  t.is((await run(a, prepare)).status, 'ready');
  const one = randomUUID(),
    two = randomUUID(),
    three = randomUUID();
  const inserted = await Promise.all([
    run(
      a,
      save(one, {
        code: 'نمونه-a',
        estimate: 10,
        phase: 'a',
        private: 'hidden',
      })
    ),
    run(a, save(two, { code: 'نمونه-b', estimate: 0, phase: 'a' })),
    run(a, save(three, { code: 'نمونه-c' })),
    run(a, save(hidden, { code: 'نمونه-d', estimate: 45, phase: 'b' })),
    run(a, save(partial, { code: 'نمونه-e', estimate: 100, phase: 'b' })),
  ]);
  t.true(inserted.every(s => s.status === 'ok'));
  const all = {
    measure: 'estimate',
    groupBy: 'phase',
    search: { text: 'نمونه', fields: ['code'] },
    sort: { by: 'estimate', dir: 'desc' },
    first: 1,
  };
  const page = async (
    client: SocketIOClient,
    spec: object = {},
    action = 'query'
  ) => {
    const result = await query(client, spec, action);
    if (result.status !== 'page')
      throw new Error('Expected page, received ' + JSON.stringify(result));
    return result;
  };
  t.is((await page(a, all)).total, 5);
  t.is((await page(b)).total, 4);
  const first = await page(b, all);
  t.is(first.total, 3);
  t.deepEqual(first.measures, { present: 2, missing: 1, sum: 10, average: 5 });
  t.deepEqual(first.groups, [
    {
      key: 'a',
      count: 2,
      measures: { present: 2, missing: 0, sum: 10, average: 5 },
    },
    {
      key: null,
      count: 1,
      measures: { present: 0, missing: 1, sum: 0, average: null },
    },
  ]);
  t.deepEqual(
    first.items.map(r => r.id),
    [one]
  );
  t.false('sequence' in first.items[0]);
  t.false('private' in first.items[0].values);
  t.truthy(first.next);
  const denied = { status: 'error', code: 'permission_denied' } as const;
  const stale = { status: 'error', code: 'stale' } as const;
  for (const test of [
    { filters: [{ field: 'private', op: 'empty' }] },
    { sort: { by: 'private', dir: 'asc' } },
    { search: { text: 'hidden', fields: ['private'] } },
  ])
    t.deepEqual(await query(b, test), denied);
  t.deepEqual(await query(b, {}, 'export'), denied);
  const full = await page(a, { first: 2 }, 'export');
  t.is(full.total, 5);
  const next = await page(a, { after: full.next }, 'export');
  t.is(next.snapshot, full.snapshot);
  t.deepEqual(
    [...full.items, ...next.items].map(r => r.id),
    [one, two, three, hidden, partial].sort()
  );
  t.deepEqual(await query(a, { ...all, after: first.next }), stale);
  t.deepEqual(await query(b, { after: first.next }), stale);
  const secret = inserted[3];
  if (secret.status !== 'ok') throw new Error('Missing fixture');
  await run(other, save(hidden, { estimate: 90 }, secret.record.version));
  const tail = await page(b, { ...all, after: first.next, first: 2 });
  t.is(tail.snapshot, first.snapshot);
  t.deepEqual(
    tail.items.map(r => r.id),
    [two, three]
  );
  t.falsy(tail.next);
  t.deepEqual(await query(a, { snapshot: full.snapshot }, 'export'), stale);
  t.is(
    (
      await page(b, {
        filters: [
          { field: 'phase', op: 'eq', value: 'a' },
          { field: 'estimate', op: 'gte', value: 1 },
        ],
      })
    ).total,
    1
  );
  t.is(
    (
      await page(b, {
        filters: [{ field: 'code', op: 'contains', value: '%' }],
      })
    ).total,
    0
  );
  t.is(
    (await page(b, { filters: [{ field: 'estimate', op: 'empty' }] })).total,
    1
  );
  t.deepEqual(await query(b, { measure: 'code' }), {
    status: 'error',
    code: 'invalid',
  });
  await run(other, save(one, { phase: 'b' }, first.items[0].version));
  t.deepEqual(await query(b, { ...all, after: first.next }), stale);
  const current = await page(b, all);
  await db.$executeRaw`UPDATE workspace_sync_permission_generations SET generation=generation+1 WHERE workspace_id=${workspaceId}`;
  t.deepEqual(await query(b, { ...all, after: current.next }), stale);
});

test('structured records page an indexed collection at the workspace quota', async t => {
  const { a, query, enroll, prepare, run, scope, db } = await recordFixture(t);
  const { workspaceId: w, extensionId: e, accountId: u } = scope;
  await enroll();
  await run(a, prepare);
  await db.$executeRaw`INSERT INTO extension_records(workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by)
    SELECT ${w},${e},'entry',gen_random_uuid(),gen_random_uuid(),i,
      jsonb_build_object('code','row-'||i,'estimate',i,'phase',CASE WHEN i%2=0 THEN 'a' ELSE 'b' END),${u},${u}
      FROM generate_series(1,10000) AS i`;
  await db.$executeRaw`UPDATE extension_record_types SET issued=10000 WHERE workspace_id=${w} AND extension_id=${e}`;
  const selection = {
    first: 7,
    sort: { by: 'estimate', dir: 'desc' },
    measure: 'estimate',
    groupBy: 'phase',
    search: { text: 'ROW-', fields: ['code'] },
  };
  const start = performance.now();
  const first = await query(a, selection);
  if (first.status !== 'page') throw new Error('Expected first page');
  const second = await query(a, { ...selection, after: first.next });
  if (second.status !== 'page') throw new Error('Expected second page');
  t.log(
    'Two sorted, grouped 10k-row searches over live sockets',
    Math.round(performance.now() - start),
    'ms'
  );
  t.is(first.total, 10000);
  t.is(first.items.length, 7);
  t.is(first.measures?.sum, 50005000);
  t.deepEqual(
    first.groups?.map(g => g.count),
    [5000, 5000]
  );
  t.is(second.items[0].values.estimate, 9993);
  const found = await query(a, {
    filters: [{ field: 'code', op: 'eq', value: 'row-9191' }],
  });
  if (found.status !== 'page') throw new Error('Expected indexed lookup');
  t.is(found.total, 1);
  t.is(found.items[0].values.estimate, 9191);
  t.true(Buffer.byteLength(JSON.stringify(first)) < 8192);
});

test('structured records validate transitions, dependent fields and related rows under current permissions', async t => {
  const {
    a,
    b,
    other,
    enroll,
    run,
    policy,
    prepare,
    save,
    query,
    db,
    workspaceId,
  } = await recordFixture(t, false, true);
  const auth = await enroll();
  t.is((await run(a, prepare)).status, 'ready');
  const parent = randomUUID(),
    id = randomUUID(),
    missing = randomUUID();
  const invalid = (
    field: string,
    code: 'reference' | 'transition' | 'required' | 'condition'
  ) => ({ status: 'invalid' as const, issues: [{ field, code }] });
  const base = {
    code: 'one',
    phase: 'a',
    due: '2026-03-10',
    labels: ['a', 'b'],
  };
  t.deepEqual(
    await run(a, save(parent, { ...base, phase: 'b', estimate: 10 })),
    invalid('phase', 'transition')
  );
  t.deepEqual(
    await run(a, save(parent, { ...base, related: missing })),
    invalid('related', 'reference')
  );
  const root = await run(b, save(parent, base));
  if (root.status !== 'ok') throw new Error('Rejected root');
  t.deepEqual(
    await run(
      a,
      save(
        parent,
        { related: parent, phase: 'b', estimate: 1 },
        root.record.version
      )
    ),
    invalid('related', 'reference')
  );
  t.deepEqual(
    await run(b, {
      action: 'get',
      id: parent,
      writable: {
        operation: 'change',
        fields: ['phase', 'estimate'],
        proposal: {
          values: { phase: 'b', estimate: 1 },
          expected: root.record.version,
        },
      },
    }),
    invalid('phase', 'transition')
  );
  const edge = { code: 'child', phase: 'a', estimate: 4, related: parent };
  const child = await run(b, save(id, edge));
  if (child.status !== 'ok') throw new Error('Rejected child');
  const filters = await query(b, {
    filters: [
      { field: 'due', op: 'gte', value: '2026-01-01' },
      { field: 'due', op: 'lt', value: '2027-01-01' },
      { field: 'labels', op: 'contains', value: 'b' },
    ],
  });
  if (filters.status !== 'page') throw new Error('Expected date selection');
  t.deepEqual(
    filters.items.map(x => x.id),
    [parent]
  );
  const q = {
    filters: [{ field: 'related', op: 'eq', value: parent }],
    groupBy: 'related',
    measure: 'estimate',
  };
  const inverse = await query(a, q);
  if (inverse.status !== 'page') throw new Error('Expected inverse query');
  t.is(inverse.total, 1);
  t.deepEqual(inverse.groups, [
    {
      key: parent,
      count: 1,
      measures: { present: 1, missing: 0, sum: 4, average: 4 },
    },
  ]);
  t.deepEqual(
    await run(
      b,
      save(parent, { phase: 'b', estimate: 1 }, root.record.version)
    ),
    invalid('phase', 'transition')
  );
  t.deepEqual(
    await run(a, save(parent, { phase: 'b' }, root.record.version)),
    invalid('estimate', 'required')
  );
  const changed = await run(
    other,
    save(parent, { phase: 'b', estimate: 1 }, root.record.version)
  );
  if (changed.status !== 'ok') throw new Error('Rejected authorized change');
  t.deepEqual(
    await run(a, save(parent, { phase: 'a' }, changed.record.version)),
    invalid('phase', 'transition')
  );
  t.deepEqual(
    await run(b, save(id, { estimate: 8 }, child.record.version)),
    invalid('related', 'condition')
  );
  t.deepEqual(
    await run(b, save(missing, { ...edge, code: 'another' })),
    invalid('related', 'condition')
  );
  await enroll(auth.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', record: parent, roles: ['owner'] }],
    },
  });
  const read = await run(b, { action: 'get', id });
  if (read.status !== 'ok') throw new Error('Denied entire child');
  t.false('related' in read.record.values);
  const queryResult = await query(b, q);
  if (queryResult.status !== 'page') throw new Error('Denied inverse lookup');
  t.deepEqual(
    [queryResult.items, queryResult.groups, queryResult.total],
    [[], [], 0]
  );
  t.deepEqual(await run(b, save(id, { related: null }, child.record.version)), {
    status: 'error',
    code: 'permission_denied',
  });
  t.deepEqual(await run(b, save(missing, { ...edge, code: 'unused' })), {
    status: 'error',
    code: 'permission_denied',
  });
  const [deps] = await db.$queryRaw<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM extension_record_references WHERE workspace_id=${workspaceId}`;
  t.is(deps.n, 1);
  t.is(
    (await run(a, save(id, { related: null }, child.record.version))).status,
    'ok'
  );
  const [cleared] = await db.$queryRaw<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM extension_record_references WHERE workspace_id=${workspaceId}`;
  t.is(cleared.n, 0);
});

test('structured records permit unrelated edits without disclosing whether a hidden reference is populated', async t => {
  const { a, b, run, enroll, prepare, save } = await recordFixture(
    t,
    false,
    true
  );
  await enroll();
  await run(a, prepare);
  const target = randomUUID();
  await run(a, save(target, { code: 'target', phase: 'a' }));
  for (const present of [true, false]) {
    const id = randomUUID();
    await run(
      a,
      save(id, {
        code: id,
        phase: 'a',
        ...(present ? { privateLink: target } : {}),
      })
    );
    const row = await run(b, { action: 'get', id });
    if (row.status !== 'ok') throw new Error('Rejected visible row');
    t.false('privateLink' in row.record.values);
    const changed = await run(b, save(id, { estimate: 4 }, row.record.version));
    if (changed.status !== 'ok') throw new Error('Refused unrelated edit');
    t.false('privateLink' in changed.record.values);
    const saved = await run(a, { action: 'get', id });
    if (saved.status !== 'ok') throw new Error('No saved row');
    if (present) t.is(saved.record.values.privateLink, target);
    else t.false('privateLink' in saved.record.values);
  }
});

test('structured records roll back the last failed write including sequences, audit, history and deliveries', async t => {
  const {
    a,
    other,
    transaction,
    query,
    run,
    prepare,
    save,
    enroll,
    workspaceId,
    db,
  } = await recordFixture(t);
  await enroll();
  await run(a, prepare);
  const left = randomUUID(),
    right = randomUUID(),
    key = createRetryKey();
  const write = (id: string, code: string) => ({
    id,
    type: 'entry',
    version: 1,
    values: { code },
  });
  const batch = {
    retryKey: key,
    origin: randomUUID(),
    operations: [write(left, 'a'), write(right, 'b')],
  };
  const counts = async () => {
    const [result] = await db.$queryRaw<
      {
        records: number;
        events: number;
        audit: number;
        work: number;
        receipts: number;
        issued: number;
      }[]
    >`SELECT
       (SELECT count(*)::int FROM extension_records WHERE workspace_id=${workspaceId}) AS records,
       (SELECT count(*)::int FROM extension_record_events WHERE workspace_id=${workspaceId}) AS events,
       (SELECT count(*)::int FROM extension_record_audit WHERE workspace_id=${workspaceId}) AS audit,
       (SELECT count(*)::int FROM extension_record_events JOIN extension_change_outbox USING(event_id) WHERE workspace_id=${workspaceId}) AS work,
       (SELECT count(*)::int FROM extension_record_receipts WHERE workspace_id=${workspaceId}) AS receipts,
       (SELECT issued::int FROM extension_record_types WHERE workspace_id=${workspaceId}) AS issued`;
    return result;
  };
  const preview = await transaction(a, { action: 'plan', transaction: batch });
  if (preview.status !== 'review')
    throw new Error('Review was not offered: ' + JSON.stringify(preview));
  t.deepEqual(preview.before, [null, null]);
  t.deepEqual(await counts(), {
    records: 0,
    events: 0,
    audit: 0,
    work: 0,
    receipts: 0,
    issued: 0,
  });
  // A second actual client takes the last operation's unique value.
  const concurrent = await run(other, save(randomUUID(), { code: 'b' }));
  if (concurrent.status !== 'ok')
    throw new Error('Unexpected competing result');
  const result = await transaction(
    a,
    { action: 'commit', transaction: batch },
    preview.review
  );
  t.deepEqual(result, {
    status: 'rejected',
    index: 1,
    code: 'invalid',
    issues: [{ field: 'code', code: 'duplicate' }],
  });
  t.deepEqual(await counts(), {
    records: 1,
    events: 1,
    audit: 1,
    work: 1,
    receipts: 1,
    issued: 1,
  });
  t.deepEqual(
    await transaction(other, { action: 'receipt', retryKey: key }),
    result
  );
  t.deepEqual(
    await transaction(other, { action: 'plan', transaction: batch }),
    result
  );
  const check = await query(a);
  if (check.status !== 'page') throw new Error('Expected page');
  t.deepEqual(
    check.items.map(i => i.id),
    [concurrent.record.id]
  );
  t.deepEqual(
    await transaction(a, {
      action: 'plan',
      transaction: { ...batch, operations: [write(left, 'different')] },
    }),
    { status: 'error', code: 'conflict' }
  );
});

test('structured records bind atomic decisions and recover lost replies without duplicating effects', async t => {
  const { a, other, b, transaction, run, prepare, enroll, workspaceId, db } =
    await recordFixture(t);
  const active = await enroll();
  await run(a, prepare);
  const base = {
    type: 'entry',
    version: 1,
    id: randomUUID(),
    values: { code: 'first' },
  };
  const batch = { retryKey: createRetryKey(), operations: [base] };
  const plan = { action: 'plan', transaction: batch };
  const commit = { action: 'commit', transaction: batch };
  const preview = await transaction(a, plan);
  if (preview.status !== 'review') throw new Error('No review');
  const stale = { status: 'error', code: 'stale' } as const;
  t.deepEqual(await transaction(other, commit, preview.review), stale);
  t.deepEqual(
    await transaction(
      a,
      { ...commit, transaction: { ...batch, origin: randomUUID() } },
      preview.review
    ),
    stale
  );
  t.deepEqual(await transaction(a, commit, preview.review), stale);
  const [left, right] = await Promise.all([
    transaction(a, plan),
    transaction(other, plan),
  ]);
  if (left.status !== 'review' || right.status !== 'review')
    throw new Error('Expected two previews');
  const [one, two] = await Promise.all([
    transaction(a, commit, left.review),
    transaction(other, commit, right.review),
  ]);
  t.deepEqual(one, two);
  if (one.status !== 'committed') throw new Error('Missing receipt');
  t.true(one.items[0].changed);
  t.deepEqual(await transaction(a, commit, left.review), stale);
  t.deepEqual(await transaction(other, plan), one);
  t.deepEqual(
    await transaction(other, { action: 'receipt', retryKey: batch.retryKey }),
    one
  );
  t.deepEqual(
    await transaction(b, { action: 'receipt', retryKey: batch.retryKey }),
    { status: 'error', code: 'not_found' }
  );
  const [events] = await db.$queryRaw<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM extension_record_events
    WHERE operation_id=${one.operationId}::uuid AND workspace_id=${workspaceId}`;
  t.is(events.n, 1);
  const edit = (value: string) => ({
    retryKey: createRetryKey(),
    operations: [
      { ...base, expected: one.items[0].version, values: { code: value } },
    ],
  });
  const first = edit('one'),
    second = edit('two');
  const [p, q] = await Promise.all([
    transaction(a, { action: 'plan', transaction: first }),
    transaction(other, { action: 'plan', transaction: second }),
  ]);
  if (p.status !== 'review' || q.status !== 'review')
    throw new Error('Expected edit previews');
  t.deepEqual(p.before, [{ code: 'first' }]);
  const outcomes = await Promise.all([
    transaction(a, { action: 'commit', transaction: first }, p.review),
    transaction(other, { action: 'commit', transaction: second }, q.review),
  ]);
  t.deepEqual(outcomes.map(o => o.status).sort(), ['committed', 'rejected']);
  t.true(outcomes.some(o => o.status === 'rejected' && o.code === 'stale'));
  await enroll(active.policyVersion);
  t.deepEqual(
    await transaction(a, { action: 'receipt', retryKey: batch.retryKey }),
    { status: 'error', code: 'permission_denied' }
  );
});

test('structured records recheck related rows after the whole transaction and refuse changed or unauthorized scopes', async t => {
  const {
    a,
    b,
    transaction,
    run,
    prepare,
    save,
    enroll,
    privateSchema,
    query,
  } = await recordFixture(t, false, true);
  await enroll();
  await run(a, prepare);
  await run(
    a,
    { action: 'prepare', schema: privateSchema },
    { type: 'private' }
  );
  const parent = randomUUID(),
    child = randomUUID();
  const saved = await run(a, save(parent, { code: 'parent', phase: 'a' }));
  if (saved.status !== 'ok') throw new Error('Rejected parent');
  const dependent = {
    type: 'entry',
    version: 1,
    id: child,
    values: { code: 'child', phase: 'a', related: parent },
  };
  const edit = {
    type: 'entry',
    version: 1,
    id: parent,
    expected: saved.record.version,
    values: { phase: 'b', estimate: 7 },
  };
  const bad = { retryKey: createRetryKey(), operations: [dependent, edit] };
  t.deepEqual(await transaction(a, { action: 'plan', transaction: bad }), {
    status: 'rejected',
    index: 0,
    code: 'invalid',
    issues: [{ field: 'related', code: 'condition' }],
  });
  const unrelated = {
    ...dependent,
    type: 'private',
    id: randomUUID(),
    values: { phase: 'a', code: 'admin' },
  };
  const request = {
    retryKey: createRetryKey(),
    operations: [dependent, unrelated],
  };
  const plan = { action: 'plan', transaction: request };
  t.deepEqual(await transaction(b, plan), {
    status: 'error',
    code: 'permission_denied',
  });
  const before = await query(a);
  if (before.status !== 'page') throw new Error('No page');
  t.is(before.total, 1);
  t.is(before.items[0].version, saved.record.version);
  const review = await transaction(a, plan);
  if (review.status !== 'review') throw new Error('No cross-type approval');
  const result = await transaction(
    a,
    { action: 'commit', transaction: request },
    review.review
  );
  if (result.status !== 'committed')
    throw new Error('Rejected authorized cross-type changes');
  t.deepEqual(
    result.items.map(item => item.type),
    ['entry', 'private']
  );
  t.is(
    (await run(a, { action: 'get', id: unrelated.id }, { type: 'private' }))
      .status,
    'ok'
  );
  for (const time of [Date.now() - 31 * 86400000, Date.now() + 600000]) {
    const retryKey = createRetryKey(time);
    t.deepEqual(await transaction(a, { action: 'receipt', retryKey }), {
      status: 'error',
      code: 'stale',
    });
    t.deepEqual(
      await transaction(a, {
        action: 'plan',
        transaction: { ...request, retryKey },
      }),
      { status: 'error', code: 'stale' }
    );
  }
});

test('structured records replay only visible changes and detect gaps or an expired role', async t => {
  const {
    a,
    b,
    other,
    owner,
    enroll,
    run,
    policy,
    changes,
    prepare,
    save,
    workspaceId,
    db,
  } = await recordFixture(t);
  const secret = randomUUID(),
    id = randomUUID(),
    hiddenValue = randomUUID();
  const permissions = {
    ...policy,
    restrictions: [
      { type: 'entry', record: secret, roles: ['owner'] },
      { type: 'entry', record: id, field: 'estimate', roles: ['owner'] },
    ],
  };
  const enrolled = await enroll(null, { policy: permissions });
  await run(a, prepare);
  const start = await changes(b, { tail: true });
  if (start.status !== 'page')
    throw new Error('Empty history failed ' + JSON.stringify(start));
  t.deepEqual(start.events, []);
  const head = await changes(b, {}, true);
  if (head.status !== 'head') throw new Error('Missing change detector');
  const privateResult = await run(a, save(secret, { code: hiddenValue }));
  t.is(privateResult.status, 'ok');
  const same = await changes(b, {}, true);
  t.is(same.status === 'head' && same.marker, head.marker);
  t.deepEqual(await changes(b, { id: secret }), {
    status: 'error',
    code: 'permission_denied',
  });
  const create = await run(
    a,
    save(id, { code: 'allowed', private: hiddenValue, estimate: 41 })
  );
  if (create.status !== 'ok') throw new Error('Create failed');
  const update = await run(
    other,
    save(id, { code: 'visible', estimate: 7 }, create.record.version)
  );
  t.is(update.status, 'ok');
  const one = await changes(b, { after: start.cursor, first: 1 });
  if (one.status !== 'page') throw new Error('History failed');
  t.is(one.events.length, 1);
  t.true(one.more);
  t.is(one.events[0].actor, owner.user.id);
  t.is(one.events[0].id, id);
  t.is(one.events[0].action, 'create');
  t.is(one.events[0].before, null);
  t.deepEqual(one.events[0].after?.values, { code: 'allowed' });
  t.is(one.events[0].after?.sequence, undefined);
  t.false(JSON.stringify(one).includes(hiddenValue));
  const two = await changes(b, { after: one.cursor });
  if (two.status !== 'page') throw new Error('No next page');
  t.is(two.events.length, 1);
  t.false(two.more);
  t.is(two.events[0].action, 'update');
  t.deepEqual(two.events[0].before?.values, { code: 'allowed' });
  t.deepEqual(two.events[0].after?.values, { code: 'visible' });
  t.not(two.events[0].eventId, one.events[0].eventId);
  const idle = await changes(b, { after: two.cursor });
  if (idle.status !== 'page') throw new Error('Resume failed');
  t.deepEqual(idle.events, []);
  t.is(idle.cursor, two.cursor);
  const gap = { status: 'gap' };
  t.deepEqual(await changes(a, { after: one.cursor }), gap);
  t.deepEqual(await changes(b, { id, after: one.cursor }), gap);
  const all = await changes(a, { id });
  if (all.status !== 'page') throw new Error('Owner history failed');
  t.is(all.events.length, 2);
  t.is(all.events[0].after?.values.private, hiddenValue);
  t.is(all.events[1].before?.values.estimate, 41);
  t.is(all.events[1].after?.values.estimate, 7);
  const reloaded = await changes(other, { id, after: all.cursor });
  if (reloaded.status !== 'page')
    throw new Error('Second authorized session failed');
  t.is(reloaded.events.length, 0);
  await db.$executeRaw`UPDATE extension_record_events SET occurred_at=now()-interval '31 days'
   WHERE event_id=${one.events[0].eventId}::uuid`;
  t.deepEqual(await changes(b, { after: one.cursor }), gap);
  const worker = new ExtensionMaintenance(db, app.get(RecordTickets));
  t.is(await worker.sweep(), 1);
  t.is(await worker.sweep(), 0);
  const current = await enroll(enrolled.policyVersion, { policy: permissions });
  t.deepEqual(await changes(b, { after: two.cursor }), gap);
  await enroll(current.policyVersion, {
    policy: {
      ...permissions,
      roles: permissions.roles.map(r =>
        r.key === 'author' ? { ...r, actions: ['view'] } : r
      ),
    },
  });
  t.deepEqual(await changes(b), { status: 'error', code: 'permission_denied' });
  t.is((await changes(b, {}, true)).status, 'head');
  await db.$executeRaw`UPDATE extension_record_event_days SET writes=50000 WHERE workspace_id=${workspaceId}`;
  t.deepEqual(await run(a, save(randomUUID(), { code: 'quota' })), {
    status: 'error',
    code: 'limit',
  });
  await db.$executeRaw`UPDATE extension_record_event_days SET day=day-31 WHERE workspace_id=${workspaceId}`;
  t.is((await run(a, save(randomUUID(), { code: 'recovered' }))).status, 'ok');
});

async function migrationFixture(t: ExecutionContext, custom = false) {
  const s = await recordFixture(t, true, true);
  const { a, b, schema, enroll, run, prepare, check, scope } = s;
  if (custom) Object.assign(schema, { customizable: true });
  let policy = await enroll();
  t.is((await run(a, prepare)).status, 'ready');
  const renames = [
    { from: 'code', to: 'key' },
    { from: 'asset', to: 'document' },
    { from: 'related', to: 'parent' },
  ];
  const key = (name: string) => renames.find(r => r.from === name)?.to ?? name;
  const next = {
    ...schema,
    version: 2,
    fields: [
      ...schema.fields.map(f => ({ ...f, key: key(f.key) })),
      { key: 'tag', kind: 'text' },
    ],
    checks: {
      version: 1,
      rules: schema.checks?.rules.map(r => ({ ...r, field: key(r.field) })),
    },
  };
  const proposal = {
    direction: 'upgrade',
    fromVersion: 1,
    renames,
  };
  const reverse = {
    direction: 'rollback',
    fromVersion: 2,
    renames: renames.map(r => ({ from: r.to, to: r.from })),
  };
  type Target = { type: string; version: number };
  const approve = async (target: Target, release = {}) => {
    policy = await enroll(
      policy.policyVersion,
      { definitions: [target] },
      release
    );
  };
  const session = async (target: Target, client = a) => {
    const result = await check(client, { action: 'connect', schema: target });
    if (result.status !== 'connected') throw new Error('No migration lease');
    return {
      ...scope,
      ...(client === b ? { accountId: s.member.user.id } : {}),
      type: target.type,
      version: target.version,
      authority: result.authority,
    };
  };
  const preview = async (spec = proposal, target: Target = next, client = a) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.migration', {
        ...(await session(target, client)),
        task: { action: 'migration-review', spec },
      })
    ).result;
  const apply = async (
    review: unknown,
    spec = proposal,
    target: Target = next
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.records.migration.apply', {
        ...(await session(target)),
        task: { action: 'migration-step', spec },
        review,
      })
    ).result;
  const migrate = async (spec = proposal, target: Target = next) => {
    let result = await preview(spec, target);
    while (result.status === 'preview' || result.status === 'validated') {
      result = await apply(result.review, spec, target);
    }
    return result;
  };
  return {
    ...s,
    approve,
    next,
    proposal,
    reverse,
    preview,
    apply,
    migrate,
    session,
  };
}

test('Z04 runtime fields opt-in uses a fresh version and a pending release can be re-approved', async t => {
  const s = await recordFixture(t);
  const old = await s.enroll();
  t.is((await s.run(s.a, s.prepare)).status, 'ready');
  const release = {
    packageVersion: '1.2.4',
    packageDigest: 'sha256:' + '2'.repeat(64),
  };
  const enabled = { ...s.schema, customizable: true };
  const grant = (expected: string, schema: object) =>
    s.enroll(expected, { definitions: [schema] }, release);
  await t.throwsAsync(grant(old.policyVersion, enabled), {
    message: /Review refused.*version/,
  });
  t.is((await s.run(s.a, s.save(randomUUID(), { code: 'kept' }))).status, 'ok');
  const target = {
    ...enabled,
    version: 2,
    fields: [...enabled.fields, { key: 'fixed', kind: 'text' }],
  };
  const approved = await grant(old.policyVersion, target);
  const changed = await grant(approved.policyVersion, target);
  t.not(changed.policyVersion, approved.policyVersion);
  // A workspace edit cannot replace the registered part while a release is pending.
  await t.throwsAsync(
    grant(changed.policyVersion, { ...enabled, version: 3 }),
    { message: /Review refused.*version/ }
  );
});

test('Z04 runtime fields preserve rows and typed references across reviewed revisions', async t => {
  const s = await migrationFixture(t, true);
  const { a, b, schema, approve, session, use, save, run, check } = s;
  const root = randomUUID();
  const leaf = randomUUID();
  for (const [id, code] of [
    [root, 'one'],
    [leaf, 'two'],
  ] as const) {
    t.is((await run(a, save(id, { code, phase: 'a' }))).status, 'ok');
  }
  const old = await session(schema);
  const points = { key: 'points', kind: 'number', custom: { label: 'Points' } };
  const link = {
    key: 'origin',
    kind: 'reference',
    targetType: schema.type,
    custom: { label: 'Origin' },
  };
  const next = {
    ...schema,
    version: 2,
    fields: [...schema.fields, points, link],
  };
  await approve(next);
  t.deepEqual(await check(b, { action: 'connect', schema }), {
    status: 'error',
    code: 'version',
  });
  const read = { action: 'fields', schema };
  const fields = await check(b, read);
  if (fields.status !== 'fields')
    throw new Error('Expected authorized field definitions');
  t.deepEqual(fields.definition.fields.slice(-2), [points, link]);
  t.deepEqual(
    await check(b, { ...read, schema: { ...schema, sequence: false } }),
    { status: 'error', code: 'version' }
  );
  t.deepEqual(
    await check(a, read, { packageDigest: 'sha256:' + 'a'.repeat(64) }),
    { status: 'error', code: 'permission_denied' }
  );
  t.is(
    (
      await use(
        a,
        old.authority,
        save(randomUUID(), { code: 'stale', phase: 'a' })
      )
    ).status,
    'error'
  );
  t.is(
    (
      await s.migrate(
        { direction: 'upgrade', fromVersion: 1, renames: [] },
        next
      )
    ).status,
    'complete'
  );
  const current = async (target: typeof next, id: string) => {
    const { authority, version } = await session(target);
    const row = await use(a, authority, { action: 'get', id }, { version });
    if (row.status !== 'ok') throw new Error('Expected migrated row');
    return row.record;
  };
  const row = await current(next, leaf);
  t.is(row.values.code, 'two');
  t.false(Object.hasOwn(row.values, 'points'));
  const update = async (values: object) =>
    use(a, (await session(next)).authority, save(leaf, values, row.version), {
      version: 2,
    });
  t.is((await update({ points: 'wrong' })).status, 'invalid');
  t.is((await update({ origin: randomUUID() })).status, 'invalid');
  t.is((await update({ points: 7, origin: root })).status, 'ok');
  const third = {
    ...schema,
    version: 3,
    fields: [
      ...schema.fields,
      link,
      { ...points, custom: { label: 'امتیاز', retired: true } },
    ],
  };
  const upgrade = { direction: 'upgrade', fromVersion: 2, renames: [] };
  await approve(third);
  t.is((await s.migrate(upgrade, third)).status, 'complete');
  const after = await current(third, leaf);
  t.is(after.values.points, 7);
  t.is(after.values.origin, root);
  const change = async (values: object) =>
    use(
      a,
      (await session(third)).authority,
      save(leaf, values, after.version),
      { version: 3 }
    );
  t.is((await change({ points: 8 })).status, 'invalid');
  t.is((await change({ points: null })).status, 'invalid');
  t.is((await change({ points: 7 })).status, 'ok');
  await approve(next);
  t.is(
    (
      await s.migrate(
        { direction: 'rollback', fromVersion: 3, renames: [] },
        next
      )
    ).status,
    'complete'
  );
  t.is((await current(next, leaf)).values.points, 7);
  const reused = {
    ...next,
    version: 3,
    fields: [
      ...schema.fields,
      { ...points, custom: { label: 'Different v3' } },
      link,
    ],
  };
  await t.throwsAsync(approve(reused), { message: /Review refused.*version/ });
  const changedPackage = {
    ...reused,
    fields: [...schema.fields, { key: 'newFixed', kind: 'text' }, points, link],
  };
  await t.throwsAsync(
    approve(changedPackage, {
      packageVersion: '2.0.0',
      packageDigest: 'sha256:' + '3'.repeat(64),
    }),
    { message: /Review refused.*version/ }
  );
  await t.throwsAsync(approve(schema), { message: /Review refused.*conflict/ });
  t.is((await current(next, leaf)).values.points, 7);
  const incompatible = {
    ...next,
    version: 4,
    fields: [...schema.fields, { ...points, kind: 'boolean' }, link],
  };
  await t.throwsAsync(approve(incompatible), {
    message: /Review refused.*version/,
  });
  t.is((await current(next, leaf)).values.points, 7);
  const hidden = {
    ...next,
    version: 5,
    fields: [
      ...next.fields,
      {
        key: 'secret',
        kind: 'text',
        read: 'admin',
        write: 'admin',
        custom: { label: 'Private label' },
      },
    ],
  };
  await approve(hidden);
  t.deepEqual(await check(b, read), {
    status: 'error',
    code: 'permission_denied',
  });
  t.is((await check(a, read)).status, 'fields');
});

test('structured records migration resumes a validated page and rejects concurrent stale decisions', async t => {
  const s = await migrationFixture(t);
  const { workspaceId: w, extensionId: e, accountId: a } = s.scope;
  await s.db.$executeRaw`INSERT INTO extension_records
    (workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by)
    SELECT ${w},${e},'entry',gen_random_uuid(),gen_random_uuid(),i,
      jsonb_build_object('code','row-'||i,'phase','a'),${a},${a}
      FROM generate_series(1,51) AS i`;
  await s.db.$executeRaw`UPDATE extension_record_types SET issued=51
    WHERE workspace_id=${w} AND extension_id=${e} AND type_id='entry'`;
  const heldLease = await s.lease(s.a);
  await s.approve(s.next);
  t.deepEqual(await s.use(s.a, heldLease, s.prepare), {
    status: 'error',
    code: 'permission_denied',
  });
  t.deepEqual(await s.preview(s.proposal, s.next, s.b), {
    status: 'error',
    code: 'permission_denied',
  });
  const start = await s.preview();
  const concurrent = await s.preview();
  if (start.status !== 'preview' || concurrent.status !== 'preview')
    throw new Error('Missing migration preview');
  t.is(start.total, 51);
  t.is(start.completed, 0);
  t.deepEqual(start.optional, ['tag']);
  const stages = await Promise.all([
    s.apply(start.review),
    s.apply(concurrent.review),
  ]);
  t.deepEqual(stages.map(r => r.status).sort(), ['error', 'validated']);
  t.true(stages.some(r => r.status === 'error' && r.code === 'stale'));
  const [unmodified] = await s.db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM extension_records
    WHERE workspace_id=${w} AND fields ? 'code'`;
  t.is(unmodified.count, 51);
  const resume = await s.preview();
  if (resume.status !== 'preview') throw new Error('Migration did not resume');
  t.is(resume.completed, 50);
  const last = await s.apply(resume.review);
  if (last.status !== 'validated') throw new Error('Last page refused');
  t.is(last.completed, 51);
  const wait = await s.preview();
  if (wait.status !== 'preview') throw new Error('Missing prepared job');
  t.is(wait.completed, 51);
  t.deepEqual(await s.apply(wait.review), {
    status: 'complete',
    total: 51,
    completed: 51,
  });
  t.is((await s.apply(last.review)).status, 'error');
  const [published] = await s.db.$queryRaw<{ count: number }[]>`
    SELECT count(*)::int AS count FROM extension_records
    WHERE workspace_id=${w} AND fields ? 'key' AND NOT fields ? 'code'`;
  t.is(published.count, 51);
  const [ledger] = await s.db.$queryRaw<
    { validated: number; actor_id: string; direction: string }[]
  >`SELECT validated,actor_id,direction FROM extension_record_migrations
      WHERE workspace_id=${w} AND finished_at IS NOT NULL`;
  t.deepEqual(ledger, { validated: 51, actor_id: a, direction: 'upgrade' });
});

test('structured records migration updates links, attached files, unique keys and views, and restores them on exact rollback', async t => {
  const s = await migrationFixture(t);
  const { a, schema, scope, next, migrate, file, run, save, db } = s;
  const parent = randomUUID(),
    id = randomUUID();
  const bytes = Buffer.from('archive content').toString('base64');
  const upload = await file(a, {
    action: 'stage',
    field: 'asset',
    id,
    mime: 'text/plain',
    bytes,
  });
  if (upload.status !== 'staged') throw new Error('File stage failed');
  t.is((await run(a, save(parent, { code: 'P', phase: 'a' }))).status, 'ok');
  const first = await run(
    a,
    save(id, {
      code: 'child',
      phase: 'a',
      asset: upload.file,
      related: parent,
    })
  );
  if (first.status !== 'ok') throw new Error('Initial create failed');
  const viewId = randomUUID();
  const view = {
    name: 'Board',
    layout: 'table',
    default: false,
    visibility: 'private',
    columns: ['code', 'asset'],
    query: { filters: [{ field: 'code', op: 'eq', value: 'child' }] },
  };
  await db.$executeRaw`INSERT INTO extension_record_views (
    workspace_id,extension_id,type_id,view_id,owner_id,revision,shared,is_default,schema_version,definition)
    VALUES(${scope.workspaceId},${scope.extensionId},'entry',${viewId}::uuid,
      ${scope.accountId},gen_random_uuid(),false,false,1,${JSON.stringify(view)}::jsonb)`;
  await s.approve(next);
  t.deepEqual(await migrate(), { status: 'complete', total: 2, completed: 2 });
  const read = { action: 'get', id };
  const access = async (task: object) =>
    s.use(a, (await s.session(next)).authority, task, { version: 2 });
  const current = await access(read);
  if (current.status !== 'ok') throw new Error('Migrated row missing');
  t.not(current.record.version, first.record.version);
  t.is(current.record.sequence, first.record.sequence);
  t.deepEqual(current.record.values, {
    key: 'child',
    phase: 'a',
    document: upload.file,
    parent,
  });
  const readFile = unwrapResponse(
    t,
    await realtimeRequest(a, 'workspace.records.file', {
      ...(await s.session(next)),
      task: { action: 'read', id, field: 'document', file: upload.file },
    })
  ).result;
  if (readFile.status !== 'file') throw new Error('Attached file missing');
  t.is(readFile.bytes, bytes);
  t.is(
    (await access(save(randomUUID(), { key: 'child', phase: 'a' }))).status,
    'invalid'
  );
  const [mapped] = await db.$queryRaw<
    { schema_version: number; definition: typeof view }[]
  >`
    SELECT schema_version,definition FROM extension_record_views WHERE view_id=${viewId}::uuid`;
  t.is(mapped.schema_version, 2);
  t.deepEqual(mapped.definition.columns, ['key', 'document']);
  t.is(mapped.definition.query.filters[0].field, 'key');
  const [linked] = await db.$queryRaw<{ field_id: string }[]>`
    SELECT field_id FROM extension_record_references WHERE record_id=${id}::uuid`;
  t.is(linked.field_id, 'parent');
  await s.approve(schema);
  t.deepEqual(await migrate(s.reverse, schema), {
    status: 'complete',
    total: 2,
    completed: 2,
  });
  const old = await run(a, read);
  if (old.status !== 'ok') throw new Error('Rollback lost a row');
  t.deepEqual(old.record.values, first.record.values);
  t.not(old.record.version, first.record.version);
  const fileAtSource = await file(a, {
    action: 'read',
    id,
    field: 'asset',
    file: upload.file,
  });
  if (fileAtSource.status !== 'file')
    throw new Error('Rollback lost an attachment');
  t.is(fileAtSource.bytes, bytes);
  const [events] = await db.$queryRaw<{ total: number }[]>`
    SELECT count(*)::int AS total FROM extension_record_events
    WHERE workspace_id=${scope.workspaceId} AND schema_version=1 AND current_value->'values' ? 'code'`;
  t.is(events.total, 2);
});

test('structured records migration refuses destructive maps, changed source stamps and rollback across newer edits', async t => {
  const s = await migrationFixture(t);
  const { a, next, scope, schema } = s;
  const id = randomUUID();
  t.is((await s.run(a, s.save(id, { code: 'keep', phase: 'a' }))).status, 'ok');
  await s.approve(next);
  t.deepEqual(await s.preview({ ...s.proposal, renames: [] }), {
    status: 'error',
    code: 'version',
  });
  const preview = await s.preview();
  if (preview.status !== 'preview') throw new Error('Cannot start migration');
  const held = await s.apply(preview.review);
  if (held.status !== 'validated') throw new Error('Cannot validate migration');
  await s.db.$executeRaw`UPDATE extension_records SET revision=gen_random_uuid()
    WHERE workspace_id=${scope.workspaceId} AND record_id=${id}::uuid`;
  t.deepEqual(await s.apply(held.review), { status: 'error', code: 'stale' });
  const restarted = await s.preview();
  if (restarted.status !== 'preview')
    throw new Error('Cannot restart migration');
  t.is(restarted.completed, 0);
  t.is((await s.migrate()).status, 'complete');
  const lease = async () => (await s.session(next)).authority;
  const current = await s.use(
    a,
    await lease(),
    { action: 'get', id },
    { version: 2 }
  );
  if (current.status !== 'ok') throw new Error('Migrated row missing');
  const updated = await s.use(
    a,
    await lease(),
    s.save(id, { tag: 'new' }, current.record.version),
    { version: 2 }
  );
  t.is(updated.status, 'ok');
  await s.approve(schema);
  t.deepEqual(await s.preview(s.reverse, schema), {
    status: 'error',
    code: 'conflict',
  });
  await s.approve(next);
  const preserved = await s.use(
    a,
    await lease(),
    { action: 'get', id },
    { version: 2 }
  );
  if (preserved.status !== 'ok') throw new Error('Live schema missing');
  t.is(preserved.record.values.tag, 'new');
});

test('structured records migration streams private views across accounts and preserves atomicity on a late incompatible view', async t => {
  const s = await migrationFixture(t);
  const {
    db,
    a,
    scope: { workspaceId: w, extensionId: e },
  } = s;
  await s.run(a, s.save(randomUUID(), { code: 'private', phase: 'a' }));
  const view = {
    name: 'Board',
    layout: 'table',
    default: false,
    visibility: 'private',
    columns: ['code'],
    query: {},
  };
  await db.$executeRaw`INSERT INTO extension_record_views (
    workspace_id,extension_id,type_id,view_id,owner_id,revision,shared,is_default,schema_version,definition)
    SELECT ${w},${e},'entry',gen_random_uuid(),'test-'||((i-1)/32),gen_random_uuid(),false,false,1,${JSON.stringify(view)}::jsonb
    FROM generate_series(1,257) AS i`;
  const last = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
  await db.$executeRaw`INSERT INTO extension_record_views (
    workspace_id,extension_id,type_id,view_id,owner_id,revision,shared,is_default,schema_version,definition)
    VALUES(${w},${e},'entry',${last}::uuid,'test-last',gen_random_uuid(),false,false,1,${JSON.stringify({ ...view, columns: ['missing'] })}::jsonb)`;
  await s.approve(s.next);
  t.deepEqual(await s.migrate(), { status: 'error', code: 'conflict' });
  const count = async (version: number, field: string) => {
    const [result] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM extension_record_views WHERE workspace_id=${w}
      AND schema_version=${version} AND definition->'columns'->>0=${field}`;
    return result.n;
  };
  t.is(await count(1, 'code'), 257);
  t.is(await count(2, 'key'), 0);
  await db.$executeRaw`DELETE FROM extension_record_views
    WHERE workspace_id=${w} AND view_id=${last}::uuid`;
  t.is((await s.migrate()).status, 'complete');
  t.is(await count(2, 'key'), 257);
});

test('saved views keep personal definitions private and enforce permissions on every read, link and open', async t => {
  const {
    a,
    b,
    other,
    member,
    scope,
    lease,
    enroll,
    run,
    prepare,
    save,
    policy,
  } = await recordFixture(t);
  const approved = await enroll();
  await run(a, prepare);
  const target = randomUUID();
  await run(
    a,
    save(target, {
      code: 'public',
      private: 'owner-only',
      phase: 'a',
      estimate: 7,
    })
  );
  const request = async (
    client: SocketIOClient,
    task: object,
    review?: unknown
  ) => {
    const input = {
      ...scope,
      ...(client === b ? { accountId: member.user.id } : {}),
      type: 'entry',
      version: 1,
      authority: await lease(client),
      task,
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.views.apply', {
            ...input,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.views', input)
        ).result;
  };
  const shared = {
    name: 'Visible',
    visibility: 'shared',
    layout: 'board',
    columns: ['code'],
    query: { groupBy: 'phase', measure: 'estimate' },
    default: false,
  };
  const draft = (definition: object) => ({
    id: randomUUID(),
    visibility: 'shared',
    expected: null,
    definition,
  });
  const saveView = async (change: object) => {
    const answer = await request(a, { action: 'plan', change });
    if (answer.status !== 'review')
      throw new Error('Review refused: ' + JSON.stringify(answer));
    const reply = await request(a, { action: 'commit', change }, answer.review);
    if (reply.status !== 'saved')
      throw new Error('Write refused: ' + JSON.stringify(reply));
    return reply.view;
  };
  const visible = await saveView(draft(shared));
  const owner = await saveView(
    draft({
      ...shared,
      name: 'Secret filter',
      query: {
        groupBy: 'phase',
        filters: [{ field: 'private', op: 'eq', value: 'owner-only' }],
      },
    })
  );
  const mine = await saveView({
    ...draft({ ...shared, name: 'Only me', visibility: 'private' }),
    visibility: 'private',
  });
  t.deepEqual(await request(b, { action: 'list' }), {
    status: 'list',
    views: [visible],
  });
  const missing = { status: 'error', code: 'not_found' } as const;
  for (const item of [mine, owner]) {
    t.deepEqual(await request(b, { action: 'get', id: item.id }), missing);
    t.deepEqual(
      await request(b, { action: 'open', id: item.id, page: {} }),
      missing
    );
  }
  const open = { action: 'open', id: visible.id, page: {} };
  const result = await request(b, open);
  if (result.status !== 'opened')
    throw new Error('View unavailable: ' + JSON.stringify(result));
  t.deepEqual(
    result.page.items.map(row => row.values),
    [{ code: 'public' }]
  );
  t.is(result.page.measures?.sum, 7);
  t.deepEqual(await request(b, { action: 'plan', change: draft(shared) }), {
    status: 'error',
    code: 'permission_denied',
  });
  t.deepEqual(
    await request(a, {
      action: 'plan',
      change: {
        id: visible.id,
        visibility: 'private',
        expected: visible.version,
        definition: null,
      },
    }),
    missing
  );
  const candidate = () => draft({ ...shared, default: true });
  const first = candidate(),
    second = candidate();
  const [left, right] = await Promise.all([
    request(a, { action: 'plan', change: first }),
    request(other, { action: 'plan', change: second }),
  ]);
  if (left.status !== 'review' || right.status !== 'review')
    throw new Error('Both previews expected');
  const decisions = await Promise.all([
    request(a, { action: 'commit', change: first }, left.review),
    request(other, { action: 'commit', change: second }, right.review),
  ]);
  t.deepEqual(
    decisions
      .map(item => (item.status === 'error' ? item.code : item.status))
      .sort(),
    ['conflict', 'saved']
  );
  await enroll(approved.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', field: 'estimate', roles: ['owner'] }],
    },
  });
  t.deepEqual(await request(b, { action: 'list' }), {
    status: 'list',
    views: [],
  });
  t.deepEqual(await request(b, open), missing);
  t.deepEqual(await request(other, { action: 'get', id: mine.id }), {
    status: 'view',
    view: mine,
  });
});

test('registered hierarchies order visible siblings, detect cycles inside a transaction and serialize opposing moves', async t => {
  const {
    a,
    b,
    other,
    member,
    scope,
    lease,
    enroll,
    prepare,
    run,
    save,
    policy,
    transaction,
  } = await recordFixture(t, false, false, true);
  const approved = await enroll();
  t.deepEqual(await run(a, prepare), { status: 'ready' });
  const request = async (client: SocketIOClient, task: object) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.hierarchy', {
        ...scope,
        ...(client === b ? { accountId: member.user.id } : {}),
        type: 'entry',
        version: 1,
        authority: await lease(client),
        task,
      })
    ).result;
  const create = async (code: string, rank: number, parent?: string) => {
    const value = await run(
      a,
      save(randomUUID(), { code, rank, ...(parent ? { up: parent } : {}) })
    );
    if (value.status !== 'ok')
      throw new Error('Cannot create node ' + JSON.stringify(value));
    return value.record;
  };
  const root = await create('root', 1);
  const first = await create('first', 10, root.id);
  const second = await create('second', 20, root.id);
  const leaf = await create('leaf', 0, first.id);
  const children = { action: 'children', parent: root.id };
  const parents = { action: 'ancestors', id: leaf.id };
  const left = await request(a, { ...children, first: 1 });
  if (left.status !== 'page')
    throw new Error('No children ' + JSON.stringify(left));
  t.is(left.total, 2);
  t.deepEqual(left.items, [
    { id: first.id, parent: root.id, order: 10, version: first.version },
  ]);
  const right = await request(a, {
    ...children,
    after: left.next,
    snapshot: left.snapshot,
  });
  if (right.status !== 'page') throw new Error('Continuation failed');
  t.deepEqual(
    right.items.map(row => row.id),
    [second.id]
  );
  const chain = await request(b, parents);
  if (chain.status !== 'page')
    throw new Error('No ancestors ' + JSON.stringify(chain));
  t.deepEqual(
    chain.items.map(row => row.id),
    [first.id, root.id]
  );
  const invalid = {
    status: 'invalid',
    issues: [{ field: 'up', code: 'cycle' }],
  } as const;
  t.deepEqual(
    await run(a, save(root.id, { up: leaf.id }, root.version)),
    invalid
  );
  const reordered = await run(
    a,
    save(second.id, { up: root.id, rank: -2 }, second.version)
  );
  t.is(reordered.status, 'ok');
  t.deepEqual(await request(a, { ...children, after: left.next }), {
    status: 'error',
    code: 'stale',
  });
  const siblings = await request(a, children);
  if (siblings.status !== 'page') throw new Error('Missing siblings');
  t.deepEqual(
    siblings.items.map(item => item.id),
    [second.id, first.id]
  );
  const otherRoot = await create('other', 9);
  const patch = (source: typeof root, destination: typeof root) => ({
    type: 'entry',
    version: 1,
    id: source.id,
    expected: source.version,
    values: { up: destination.id },
  });
  t.deepEqual(
    await transaction(a, {
      action: 'plan',
      transaction: {
        retryKey: createRetryKey(),
        operations: [patch(root, otherRoot), patch(otherRoot, root)],
      },
    }),
    {
      status: 'rejected',
      index: 1,
      code: 'invalid',
      issues: invalid.issues,
    }
  );
  const result = await Promise.all([
    run(a, save(root.id, { up: otherRoot.id }, root.version)),
    run(other, save(otherRoot.id, { up: root.id }, otherRoot.version)),
  ]);
  t.deepEqual(result.map(item => item.status).sort(), ['invalid', 'ok']);
  t.deepEqual(
    result.find(item => item.status === 'invalid'),
    invalid
  );
  await enroll(approved.policyVersion, {
    policy: {
      ...policy,
      restrictions: [
        { type: 'entry', record: first.id, field: 'rank', roles: ['owner'] },
      ],
    },
  });
  const visible = await request(b, children);
  if (visible.status !== 'page') throw new Error('Missing visible sibling');
  // Either opposing move may have won. Only moving otherRoot below root
  // adds a visible sibling. The first child stays hidden in both outcomes.
  const permitted =
    result[1].status === 'ok' ? [second.id, otherRoot.id] : [second.id];
  t.is(visible.total, permitted.length);
  t.deepEqual(
    visible.items.map(row => row.id),
    permitted
  );
  t.deepEqual(await request(b, parents), {
    status: 'error',
    code: 'permission_denied',
  });
});

test('structured records require fresh deletion consent, reject incoming links and never reuse a removed id', async t => {
  const {
    a,
    b,
    other,
    enroll,
    run,
    changes,
    prepare,
    save,
    remove,
    policy,
    query,
  } = await recordFixture(t, false, true);
  const id = randomUUID();
  const current = await enroll();
  await run(a, prepare);
  const created = await run(
    a,
    save(id, { code: 'available later', phase: 'a', private: 'Private' })
  );
  if (created.status !== 'ok') throw new Error('Missing fixture');
  const initial = created.record.version;
  const forbidden = { status: 'error', code: 'permission_denied' };
  const stale = { status: 'error', code: 'stale' };
  t.deepEqual(await remove(b, id, initial), forbidden);
  const first = await remove(a, id, initial);
  if (first.status !== 'review') throw new Error('Missing approval');
  t.is(first.before.version, initial);
  t.is(first.before.values.private, 'Private');
  t.deepEqual(await remove(other, id, initial, first.review), stale);
  const second = await remove(a, id, initial);
  if (second.status !== 'review') throw new Error('Missing second approval');
  const changed = await run(other, save(id, { estimate: 3 }, initial));
  if (changed.status !== 'ok') throw new Error('Update failed');
  t.deepEqual(await remove(a, id, initial, second.review), stale);
  const expected = changed.record.version;
  const third = await remove(a, id, expected);
  if (third.status !== 'review') throw new Error('Missing third approval');
  const child = randomUUID();
  const linked = await run(
    a,
    save(child, { code: 'child', phase: 'a', related: id })
  );
  if (linked.status !== 'ok') throw new Error('Link failed');
  const conflict = { status: 'error', code: 'conflict' };
  t.deepEqual(await remove(a, id, expected, third.review), conflict);
  t.deepEqual(await remove(a, id, expected, third.review), stale);
  t.deepEqual(await remove(a, id, expected), conflict);
  const unlink = await run(
    a,
    save(child, { related: null }, linked.record.version)
  );
  t.is(unlink.status, 'ok');
  const grant = await remove(a, id, expected);
  if (grant.status !== 'review') throw new Error('Missing final approval');
  const applied = await remove(a, id, expected, grant.review);
  t.deepEqual(applied, { status: 'removed', id });
  t.deepEqual(await remove(a, id, expected, grant.review), stale);
  t.deepEqual(await run(a, { action: 'get', id }), {
    status: 'error',
    code: 'not_found',
  });
  t.deepEqual(
    await run(a, save(id, { code: 'try again', phase: 'a' })),
    conflict
  );
  const replacement = await run(
    a,
    save(randomUUID(), { phase: 'a', code: 'available later' })
  );
  if (replacement.status !== 'ok')
    throw new Error('Unique value is still claimed');
  t.is(replacement.record.sequence, 3);
  const page = await query(a);
  if (page.status !== 'page') throw new Error('No current rows');
  t.is(page.total, 2);
  const log = await changes(a, { id });
  if (log.status !== 'page') throw new Error('Missing deletion event');
  t.deepEqual(
    log.events.map(e => e.action),
    ['create', 'update', 'delete']
  );
  t.is(log.events.at(-1)?.before?.version, expected);
  t.is(log.events.at(-1)?.after, null);
  const pending = await remove(
    a,
    replacement.record.id,
    replacement.record.version
  );
  if (pending.status !== 'review') throw new Error('Missing preview');
  const narrowed = await enroll(current.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', field: 'private', roles: [] }],
    },
  });
  t.deepEqual(
    await remove(
      a,
      replacement.record.id,
      replacement.record.version,
      pending.review
    ),
    forbidden
  );
  t.deepEqual(
    await remove(a, replacement.record.id, replacement.record.version),
    forbidden
  );
  await enroll(narrowed.policyVersion);
  t.deepEqual(
    await remove(
      a,
      replacement.record.id,
      replacement.record.version,
      pending.review
    ),
    stale
  );
});

test('structured records migration preserves foreign related fields omitted by the next enrollment', async t => {
  const s = await recordFixture(t);
  const dependent = {
    type: 'child',
    version: 1,
    fields: [{ key: 'entry', kind: 'reference', targetType: 'entry' }],
    checks: {
      version: 1,
      rules: [
        { kind: 'related', field: 'entry', targetField: 'phase', oneOf: ['a'] },
      ],
    },
  };
  const active = await s.enroll(null, { definitions: [s.schema, dependent] });
  t.is((await s.run(s.a, s.prepare)).status, 'ready');
  const prepared = await s.check(s.a, { action: 'connect', schema: dependent });
  if (prepared.status !== 'connected') throw new Error('Missing child lease');
  t.is(
    (
      await s.use(
        s.a,
        prepared.authority,
        { action: 'prepare', schema: dependent },
        { type: 'child' }
      )
    ).status,
    'ready'
  );
  const target = {
    ...s.schema,
    version: 2,
    fields: s.schema.fields.map(f =>
      f.key === 'phase' ? { ...f, key: 'state' } : f
    ),
  };
  const declared = {
    ...dependent,
    version: 2,
    checks: {
      ...dependent.checks,
      rules: dependent.checks.rules.map(r => ({ ...r, targetField: 'state' })),
    },
  };
  let approved = active;
  for (const definitions of [[target, declared], [target]]) {
    approved = await s.enroll(approved.policyVersion, { definitions });
    const lease = await s.check(s.a, { action: 'connect', schema: target });
    if (lease.status !== 'connected') throw new Error('Missing lease');
    const before = unwrapResponse(
      t,
      await realtimeRequest(s.a, 'workspace.records.migration', {
        ...s.scope,
        type: 'entry',
        version: 2,
        authority: lease.authority,
        task: {
          action: 'migration-review',
          spec: {
            fromVersion: 1,
            direction: 'upgrade',
            renames: [{ from: 'phase', to: 'state' }],
          },
        },
      })
    ).result;
    t.deepEqual(before, { status: 'error', code: 'version' });
  }
  await s.enroll(approved.policyVersion, {
    definitions: [s.schema, dependent],
  });
  t.is((await s.run(s.a, s.prepare)).status, 'ready');
});

export async function checkpointFixture(
  t: ExecutionContext,
  checks: RuleProfile = true,
  scoped = false
) {
  const s = await recordFixture(t, false, checks);
  if (scoped)
    Object.assign(s.schema, {
      scope: { field: 'zone' },
      fields: [
        ...s.schema.fields,
        { key: 'zone', kind: 'text', required: true },
      ],
    });
  const policy = {
    ...s.policy,
    ...(scoped
      ? {
          scopes: [
            { key: 'north', bindings: [{ native: 'admin', role: 'owner' }] },
            { key: 'closed', bindings: [] },
          ],
        }
      : {}),
    roles: s.policy.roles.map(role =>
      role.key === 'author'
        ? { ...role, actions: [...role.actions, 'automate'] }
        : role
    ),
  };
  const enrolled = await s.enroll(null, { policy });
  t.is((await s.run(s.a, s.prepare)).status, 'ready');
  const scope = async (client: SocketIOClient, source: string) => ({
    ...s.scope,
    ...(client === s.b ? { accountId: s.member.user.id } : {}),
    type: 'entry',
    version: 1,
    source,
    authority: await s.lease(client),
  });
  const read = async (task: object, client = s.a, source = 'test') =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.checkpoint', {
        ...(await scope(client, source)),
        task,
      })
    ).result;
  const checkpoint = async (client = s.a, source = 'test') => {
    const result = await read({ action: 'checkpoint' }, client, source);
    if (result.status !== 'point') throw new Error('Missing checkpoint');
    return result.point;
  };
  const lookup = (where: object, client = s.a, source = 'test') =>
    read({ action: 'mapping', lookup: where }, client, source);
  const preview = async (step: object, client = s.a, source = 'test') => {
    const result = await read({ action: 'sync-plan', step }, client, source);
    if (result.status !== 'review')
      throw new Error('No review ' + JSON.stringify(result));
    return result;
  };
  const publish = async (
    step: object,
    accepted: { review: unknown; origin: string },
    client = s.a,
    source = 'test'
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.checkpoint.apply', {
        ...(await scope(client, source)),
        task: { action: 'sync-apply', step, origin: accepted.origin },
        review: accepted.review,
      })
    ).result;
  const advance = async (step: object, client = s.a, source = 'test') => {
    const result = await publish(
      step,
      await preview(step, client, source),
      client,
      source
    );
    if (result.status !== 'saved')
      throw new Error('No checkpoint saved ' + JSON.stringify(result));
    return result;
  };
  const id = randomUUID();
  const externalId = 'external-1';
  const binding = {
    id,
    externalId,
    action: 'create',
    values: { code: 'first', phase: 'a' },
  };
  const first = { cursor: 'initial', expected: null, binding };
  return {
    ...s,
    policy,
    enrolled,
    read,
    checkpoint,
    lookup,
    preview,
    publish,
    advance,
    id,
    externalId,
    first,
  };
}

test('structured records checkpoint binds origin, external ID and account to the same committed operation', async t => {
  const {
    a,
    b,
    other,
    id,
    externalId,
    checkpoint,
    lookup,
    advance,
    first,
    changes,
    remove,
  } = await checkpointFixture(t);
  const initial = await advance(first);
  if (!initial.mapping) throw new Error('Missing mapped record');
  const { point, mapping } = initial;
  t.is(mapping.id, id);
  t.is(mapping.externalId, externalId);
  t.deepEqual(await checkpoint(other), point);
  t.is(await checkpoint(b), null);
  t.is(await checkpoint(a, 'other'), null);
  const empty = { status: 'mapping', mapping: null };
  t.deepEqual(await lookup({ externalId }, b), empty);
  t.deepEqual(await lookup({ id }, a, 'other'), empty);
  const found = { status: 'mapping', mapping };
  t.deepEqual(await lookup({ externalId }, other), found);
  t.deepEqual(await lookup({ id }), found);
  const updated = await advance(
    {
      expected: point.version,
      cursor: 'next',
      binding: {
        ...mapping,
        action: 'update',
        values: { estimate: 8 },
      },
    },
    other
  );
  t.is(updated.point.origin, point.origin);
  t.not(updated.point.version, point.version);
  t.not(updated.mapping?.version, mapping.version);
  const history = await changes(a, { id });
  if (history.status !== 'page') throw new Error('Missing history');
  t.deepEqual(
    history.events.map(change => change.origin),
    [point.origin, point.origin]
  );
  t.deepEqual(
    history.events.map(change => change.operationId),
    [initial.operationId, updated.operationId]
  );
  t.is(history.events[1].after?.values.estimate, 8);
  const member = await advance(
    {
      expected: null,
      cursor: null,
      binding: { ...updated.mapping, action: 'bind' },
    },
    b
  );
  t.not(member.point.origin, point.origin);
  if (!updated.mapping) throw new Error('Missing update');
  const reviewed = await remove(a, id, updated.mapping.version);
  if (reviewed.status !== 'review') throw new Error('Missing deletion review');
  t.is(
    (await remove(a, id, updated.mapping.version, reviewed.review)).status,
    'removed'
  );
  t.deepEqual(await lookup({ id }), empty);
  t.deepEqual(await lookup({ externalId }, b), empty);
});

test('structured records checkpoint rejects replay and stale conditional writes without advancing either side', async t => {
  const {
    a,
    other,
    first,
    id,
    preview,
    publish,
    lookup,
    checkpoint,
    run,
    changes,
    save,
  } = await checkpointFixture(t);
  const stale = { status: 'error', code: 'stale' };
  const conflict = { status: 'conflict' };
  const proposal = await preview(first);
  t.deepEqual(await publish(first, proposal, other), stale);
  t.deepEqual(
    await publish({ ...first, cursor: 'different' }, proposal),
    stale
  );
  t.deepEqual(await publish(first, proposal), stale);
  t.deepEqual(await publish(first, await preview(first), a, 'another'), stale);
  t.is(await checkpoint(), null);
  const left = await preview(first);
  const right = await preview(first, other);
  const replies = await Promise.all([
    publish(first, left),
    publish(first, right, other),
  ]);
  t.deepEqual(replies.map(result => result.status).sort(), [
    'conflict',
    'saved',
  ]);
  const result = replies.find(result => result.status === 'saved');
  if (result?.status !== 'saved' || !result.mapping)
    throw new Error('Missing saved record');
  t.deepEqual(await publish(first, left), stale);
  t.deepEqual(await publish(first, right, other), stale);
  const update = {
    expected: result.point.version,
    cursor: 'later',
    binding: { ...result.mapping, action: 'update', values: { estimate: 5 } },
  };
  const pending = await preview(update);
  const changed = await run(
    other,
    save(id, { estimate: 11 }, result.mapping.version)
  );
  if (changed.status !== 'ok') throw new Error('Concurrent update failed');
  t.deepEqual(await publish(update, pending), conflict);
  t.deepEqual(await checkpoint(), result.point);
  t.deepEqual(await lookup({ id }), {
    status: 'mapping',
    mapping: { ...result.mapping, version: changed.record.version },
  });
  const history = await changes(a, { id });
  if (history.status !== 'page') throw new Error('Missing history');
  t.is(history.events.length, 2);
  t.is(history.events[1].after?.values.estimate, 11);
});

test('structured records checkpoint enforces one-to-one mapping, explicit unlinking and ordinary record rules', async t => {
  const { first, id, advance, checkpoint, read, lookup } =
    await checkpointFixture(t);
  const preflight = (step: object) => read({ action: 'sync-plan', step });
  const firstSave = await advance(first);
  if (!firstSave.mapping) throw new Error('Missing seeded record');
  const step = { expected: firstSave.point.version, cursor: 'later' };
  for (const binding of [
    {
      ...first.binding,
      id: randomUUID(),
      values: { code: 'other', phase: 'a' },
    },
    { ...firstSave.mapping, action: 'bind', externalId: 'another' },
    { ...firstSave.mapping, action: 'unbind', externalId: 'another' },
  ])
    t.deepEqual(await preflight({ ...step, binding }), { status: 'conflict' });
  const invalid = await preflight({
    ...step,
    binding: { ...firstSave.mapping, action: 'update', values: { phase: 'b' } },
  });
  if (invalid.status !== 'invalid') throw new Error('Expected violation');
  t.true(
    invalid.issues.some(
      issue => issue.code === 'required' || issue.code === 'condition'
    )
  );
  t.deepEqual(await checkpoint(), firstSave.point);
  const dropped = await advance({
    ...step,
    binding: { ...firstSave.mapping, action: 'unbind' },
  });
  t.is(dropped.mapping, undefined);
  t.deepEqual(await lookup({ id }), { status: 'mapping', mapping: null });
  const metadata = await advance({
    expected: dropped.point.version,
    cursor: null,
  });
  t.is(metadata.point.cursor, null);
  t.is(metadata.point.origin, firstSave.point.origin);
  t.is(metadata.operationId, undefined);
  const linked = await advance({
    expected: metadata.point.version,
    cursor: 'checkpoint',
    binding: { ...firstSave.mapping, action: 'bind', externalId: 'another' },
  });
  t.is(linked.mapping?.externalId, 'another');
  t.is(linked.mapping?.version, firstSave.mapping.version);
});

test('structured records checkpoint rechecks eligibility and never reveals revoked targets', async t => {
  const {
    a,
    b,
    id,
    externalId,
    first,
    policy,
    enrolled,
    advance,
    read,
    lookup,
    preview,
    publish,
    enroll,
    checkpoint,
  } = await checkpointFixture(t);
  const denied = { status: 'error', code: 'permission_denied' };
  const saved = await advance(first, b);
  if (!saved.mapping) throw new Error('Missing binding');
  const update = {
    expected: saved.point.version,
    cursor: 'edited',
    binding: {
      action: 'update',
      ...saved.mapping,
      values: { estimate: 1 },
    },
  };
  t.deepEqual(
    await read(
      {
        action: 'sync-plan',
        step: {
          ...update,
          binding: { ...update.binding, values: { private: 'forbidden' } },
        },
      },
      b
    ),
    denied
  );
  const pending = await preview(update, b);
  const restricted = await enroll(enrolled.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', record: id, roles: ['owner'] }],
    },
  });
  t.deepEqual(await publish(update, pending, b), {
    status: 'error',
    code: 'stale',
  });
  t.deepEqual(await lookup({ externalId }, b), {
    status: 'mapping',
    mapping: null,
  });
  t.deepEqual(await lookup({ id }, b), denied);
  t.deepEqual(await read({ action: 'sync-plan', step: update }, b), denied);
  for (const external of [externalId, 'unused']) {
    const step = {
      expected: saved.point.version,
      cursor: 'later',
      binding: {
        action: 'create',
        externalId: external,
        id: randomUUID(),
        values: { code: 'second', phase: 'a' },
      },
    };
    t.deepEqual(await read({ action: 'sync-plan', step }, b), denied);
  }
  t.deepEqual(await checkpoint(b), saved.point);
  t.is(await checkpoint(a), null);
  await enroll(restricted.policyVersion);
  t.deepEqual(await read({ action: 'checkpoint' }, b), denied);
  t.deepEqual(await lookup({ externalId }, b), denied);
});

test('structured records checkpoint reserves active quota and retains only eligible rollback positions and links', async t => {
  const s = await migrationFixture(t);
  const {
    db,
    a,
    scope: { workspaceId: w, extensionId: e, accountId: owner },
  } = s;
  const { enrollmentId } = await s.lease(a);
  const id = randomUUID();
  await s.run(a, s.save(id, { code: 'checkpoint', phase: 'a' }));
  await db.$executeRaw`INSERT INTO extension_record_checkpoints
    (workspace_id,extension_id,type_id,enrollment_id,schema_version,owner_id,source_id,origin_id,revision,last_cursor)
    SELECT ${w},${e},'entry',${enrollmentId}::uuid,1,${owner},'prior'||i,gen_random_uuid(),gen_random_uuid(),'first'
    FROM generate_series(1,128) AS i`;
  await db.$executeRaw`INSERT INTO extension_record_mappings
    (workspace_id,extension_id,type_id,origin_id,record_id,external_id)
    SELECT ${w},${e},'entry',origin_id,${id}::uuid,'old'
    FROM extension_record_checkpoints WHERE workspace_id=${w} AND source_id='prior1'`;
  const count = async (schema: number) => {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM extension_record_checkpoints
      WHERE workspace_id=${w} AND schema_version=${schema}`;
    return row.n;
  };
  const read = async (
    target: typeof s.schema | typeof s.next,
    task: object,
    source = 'newer'
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.records.checkpoint', {
        ...(await s.session(target)),
        source,
        task,
      })
    ).result;
  const step = { expected: null, cursor: 'second' };
  const task = { action: 'sync-plan', step };
  t.deepEqual(await read(s.schema, task), { status: 'error', code: 'limit' });
  const upgrade = async () => {
    await s.approve(s.next);
    t.is((await s.migrate()).status, 'complete');
    const proposed = await read(s.next, task);
    if (proposed.status !== 'review')
      throw new Error('Prior schema consumed the current quota');
    const committed = unwrapResponse(
      t,
      await realtimeRequest(a, 'workspace.records.checkpoint.apply', {
        ...(await s.session(s.next)),
        source: 'newer',
        review: proposed.review,
        task: { action: 'sync-apply', step, origin: proposed.origin },
      })
    ).result;
    t.is(committed.status, 'saved');
  };
  await upgrade();
  t.is(await count(1), 128);
  t.is(await count(2), 1);
  await s.approve(s.schema);
  t.is((await s.migrate(s.reverse, s.schema)).status, 'complete');
  t.is(await count(1), 128);
  t.is(await count(2), 0);
  const restored = await read(
    s.schema,
    { action: 'mapping', lookup: { id } },
    'prior1'
  );
  if (restored.status !== 'mapping') throw new Error('Missing restored link');
  t.is(restored.mapping?.externalId, 'old');
  await upgrade();
  const third = { ...s.next, version: 3 };
  await s.approve(third);
  t.is(
    (
      await s.migrate(
        { direction: 'upgrade', fromVersion: 2, renames: [] },
        third
      )
    ).status,
    'complete'
  );
  t.is(await count(1), 0);
  t.is(await count(2), 1);
  const links = await db.$queryRaw<{ id: string }[]>`
    SELECT record_id AS id FROM extension_record_mappings WHERE workspace_id=${w}`;
  t.deepEqual(links, []);
});

export async function approvalFixture(
  t: ExecutionContext,
  checks: RuleProfile = false,
  guarded: boolean | 'tree' = false
) {
  const tree = guarded === 'tree';
  const s = await recordFixture(t, false, checks, tree);
  const extra = await loginWithCookie(app);
  await s.models.workspaceUser.set(
    s.workspaceId,
    extra.user.id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  const d = createClient(url, extra.cookieHeader);
  t.teardown(() => {
    d.disconnect();
  });
  await waitForConnect(d);
  if (guarded)
    Object.assign(s.schema, {
      scope: { field: 'zone', ...(tree && { inherit: true }) },
      fields: [
        ...s.schema.fields,
        { key: 'zone', kind: 'text', required: !tree },
      ],
    });
  const reviewers = [s.member.user.id, extra.user.id];
  const policy = {
    ...s.policy,
    roles: s.policy.roles.map(role =>
      role.key === 'author' ? { ...role, actions: ['view', 'approve'] } : role
    ),
  };
  const initialPolicy = guarded
    ? {
        ...policy,
        scopes: [
          { key: 'north', bindings: policy.bindings },
          { key: 'south', bindings: policy.bindings },
        ],
      }
    : policy;
  let enrollment = await s.enroll(null, { policy: initialPolicy });
  t.is((await s.run(s.a, s.prepare)).status, 'ready');
  const first = await s.run(
    s.a,
    s.save(randomUUID(), {
      code: 'first',
      ...(guarded ? { zone: 'north' } : {}),
      ...(tree ? { rank: 1 } : {}),
      ...(checks ? { phase: 'a' } : { estimate: 7 }),
      private: 'workspace only',
    })
  );
  if (first.status !== 'ok') throw new Error('Missing fixture');
  const row = first.record;
  if (guarded)
    enrollment = await s.enroll(enrollment.policyVersion, {
      policy: {
        ...policy,
        scopes: [
          {
            key: 'north',
            bindings: policy.bindings,
            policies: [
              {
                type: 'entry',
                rules: [
                  {
                    kind: 'approval',
                    fields: ['estimate'],
                    required: 2,
                    reviewers: ['author'],
                  },
                ],
              },
            ],
          },
          { key: 'south', bindings: policy.bindings },
        ],
      },
    });
  const session = async (client: SocketIOClient) => {
    const accountId =
      client === d
        ? extra.user.id
        : client === s.b
          ? s.member.user.id
          : s.owner.user.id;
    const lease = await s.check(client, s.connect, { accountId });
    if (lease.status !== 'connected')
      throw new Error('Missing participant lease');
    return {
      ...s.scope,
      accountId,
      type: s.schema.type,
      version: s.schema.version,
      authority: lease.authority,
    };
  };
  const ask = async (client: SocketIOClient, task: object) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.approval', {
        ...(await session(client)),
        task,
      })
    ).result;
  const preview = async (client: SocketIOClient, change: object) => {
    const response = await ask(client, { action: 'approval-plan', change });
    if (response.status !== 'review')
      throw new Error('Approval review missing ' + JSON.stringify(response));
    return response;
  };
  const apply = async (
    client: SocketIOClient,
    change: object,
    reviewed: { review: unknown; request: { revision: string } }
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'workspace.records.approval.apply', {
        ...(await session(client)),
        task: {
          action: 'approval-apply',
          change,
          revision: reviewed.request.revision,
        },
        review: reviewed.review,
      })
    ).result;
  const act = async (client: SocketIOClient, change: object) => {
    const result = await apply(client, change, await preview(client, change));
    if (result.status !== 'saved')
      throw new Error('Approval not saved ' + JSON.stringify(result));
    return result.request;
  };
  const submit = {
    id: randomUUID(),
    kind: 'submit',
    draft: {
      reviewers,
      required: 2,
      expiresAt: Date.now() + 3600_000,
      updates: [{ id: row.id, version: row.version, values: { estimate: 11 } }],
    },
  };
  const get = async (client = s.a, id = submit.id) => {
    const answer = await ask(client, { action: 'approval-get', id });
    if (answer.status !== 'details')
      throw new Error('Request unavailable ' + JSON.stringify(answer));
    return answer.request;
  };
  const decision = (revision: string, kind = 'approve', reason?: string) => ({
    kind,
    id: submit.id,
    revision,
    reason,
  });
  return {
    ...s,
    reviewers,
    policy,
    enrollment,
    d,
    row,
    session,
    ask,
    preview,
    apply,
    act,
    submit,
    get,
    decision,
  };
}

test('structured records approval commits concurrent final votes once as the requester, with participant notices', async t => {
  const {
    a,
    b,
    d,
    other,
    ask,
    act,
    submit,
    get,
    preview,
    apply,
    decision,
    row,
    changes,
    owner,
  } = await approvalFixture(t);
  const draft = await act(a, submit);
  t.is(draft.state, 'pending');
  const held = await get(b);
  t.deepEqual(held.updates[0].before, { estimate: 7 });
  t.is(held.updates[0].version, row.version);
  t.false(JSON.stringify(held).includes('workspace only'));
  const pending = await ask(d, { action: 'approval-pending', first: 3 });
  if (pending.status !== 'pending') throw new Error('No inbox');
  t.is(pending.items[0].id, draft.id);
  const yes = decision(draft.revision, 'approve', 'Reviewed · بررسی');
  const first = await preview(b, yes);
  const second = await preview(d, yes);
  const votes = await Promise.all([
    apply(b, yes, first),
    apply(d, yes, second),
  ]);
  t.deepEqual(
    votes
      .map(result =>
        result.status === 'saved' ? result.request.state : result.status
      )
      .sort(),
    ['applied', 'pending']
  );
  t.deepEqual(await apply(b, yes, first), { status: 'error', code: 'stale' });
  const committed = await get(other);
  t.is(committed.state, 'applied');
  t.is(committed.decisions.length, 2);
  t.true(
    committed.decisions.every(v => v.reason === 'Reviewed · بررسی' && v.at > 0)
  );
  t.deepEqual(committed.updates, []);
  const log = await changes(a, { id: row.id });
  if (log.status !== 'page') throw new Error('Missing history');
  t.is(log.events.length, 2);
  t.is(log.events[1].actor, owner.user.id);
  if (!committed.operationId) throw new Error('Missing approval operation');
  t.is(log.events[1].operationId, committed.operationId);
  t.is(log.events[1].after?.values.estimate, 11);
  for (const user of [a, b, d]) {
    const recent = await ask(user, { action: 'approval-updates', first: 2 });
    if (recent.status !== 'updates' || !recent.next)
      throw new Error('Missing notices');
    t.deepEqual(
      recent.items.map(i => i.kind),
      ['applied', 'approve']
    );
    const older = await ask(user, {
      action: 'approval-updates',
      first: 2,
      after: recent.next,
    });
    if (older.status !== 'updates') throw new Error('Missing earlier notices');
    t.deepEqual(
      older.items.map(i => i.kind),
      ['approve', 'submit']
    );
    t.is(
      new Set([...recent.items, ...older.items].map(i => i.eventId)).size,
      4
    );
    t.false(JSON.stringify(recent).includes('Reviewed'));
    t.deepEqual(await ask(user, { action: 'approval-pending', first: 1 }), {
      status: 'pending',
      items: [],
    });
  }
});

test('structured records approval revisions invalidate concurrent tickets, duplicate votes and withdrawn decisions', async t => {
  const {
    a,
    b,
    d,
    submit,
    get,
    act,
    ask,
    preview,
    apply,
    decision,
    changes,
    row,
  } = await approvalFixture(t);
  const current = await act(a, submit);
  const vote = decision(current.revision);
  const delayed = await preview(b, vote);
  const other = await preview(d, vote);
  await act(b, vote);
  t.deepEqual(await ask(b, { action: 'approval-plan', change: vote }), {
    status: 'error',
    code: 'conflict',
  });
  await act(
    b,
    decision(current.revision, 'withdraw', 'More information needed')
  );
  t.deepEqual(await apply(b, vote, delayed), {
    status: 'error',
    code: 'stale',
  });
  t.deepEqual(
    (await get()).decisions.map(i => i.kind),
    ['approve', 'withdraw']
  );
  await act(b, vote);
  const revise = {
    ...submit,
    kind: 'revise',
    revision: current.revision,
    draft: {
      ...submit.draft,
      required: 1,
      updates: [{ ...submit.draft.updates[0], values: { estimate: 9 } }],
    },
  };
  const replaced = await act(a, revise);
  t.not(replaced.revision, current.revision);
  t.deepEqual((await get(d)).decisions, []);
  t.deepEqual(await apply(d, vote, other), { status: 'error', code: 'stale' });
  const no = decision(replaced.revision, 'reject', 'No');
  const reviewed = await preview(d, no);
  t.deepEqual(await apply(d, { ...no, kind: 'approve' }, reviewed), {
    status: 'error',
    code: 'stale',
  });
  t.is((await act(d, no)).state, 'rejected');
  t.is((await get(b)).state, 'rejected');
  const extra = await act(a, { ...submit, id: randomUUID() });
  t.is(
    (await act(a, { kind: 'cancel', id: extra.id, revision: extra.revision }))
      .state,
    'cancelled'
  );
  const history = await changes(a, { id: row.id });
  if (history.status !== 'page') throw new Error('Missing history');
  t.is(history.events.length, 1);
});

test('structured records approval rejects self voting, hidden fields, stale records and a departed reviewer before execution', async t => {
  const s = await approvalFixture(t);
  const {
    a,
    b,
    d,
    owner,
    submit,
    reviewers,
    ask,
    act,
    preview,
    apply,
    decision,
    row,
    get,
    save,
    run,
  } = s;
  const denied = { status: 'error', code: 'permission_denied' };
  for (const draft of [
    { ...submit.draft, reviewers: [owner.user.id], required: 1 },
    {
      ...submit.draft,
      updates: [
        { ...submit.draft.updates[0], values: { private: 'restricted' } },
      ],
    },
  ])
    t.deepEqual(
      await ask(a, { action: 'approval-plan', change: { ...submit, draft } }),
      denied
    );
  const original = await act(a, submit);
  const yes = decision(original.revision);
  t.deepEqual(await ask(a, { action: 'approval-plan', change: yes }), {
    status: 'error',
    code: 'conflict',
  });
  await act(d, yes);
  const held = await preview(b, yes);
  const changed = await run(a, save(row.id, { estimate: 8 }, row.version));
  if (changed.status !== 'ok') throw new Error('Edit failed');
  t.deepEqual(await apply(b, yes, held), { status: 'error', code: 'stale' });
  t.is((await get()).state, 'invalidated');
  const updated = await act(a, {
    ...submit,
    kind: 'revise',
    revision: original.revision,
    draft: {
      ...submit.draft,
      updates: [
        { ...submit.draft.updates[0], version: changed.record.version },
      ],
    },
  });
  const next = decision(updated.revision);
  await act(d, next);
  const waiting = await preview(b, next);
  await s.models.workspaceUser.delete(s.workspaceId, reviewers[1]);
  t.deepEqual(await apply(b, next, waiting), denied);
  t.deepEqual(await ask(b, { action: 'approval-get', id: updated.id }), denied);
  t.deepEqual(await ask(b, { action: 'approval-updates', first: 10 }), {
    status: 'updates',
    items: [],
  });
  const after = await run(a, { action: 'get', id: row.id });
  if (after.status !== 'ok') throw new Error('Missing record');
  t.is(after.record.values.estimate, 8);
});

test('structured records approval respects ordinary constraints and rolls back all reviewed writes on a late collision', async t => {
  const { a, b, submit, row, act, decision, save, run, changes, get } =
    await approvalFixture(t);
  const next = await run(a, save(randomUUID(), { code: 'second' }));
  if (next.status !== 'ok') throw new Error('Missing second row');
  const request = await act(a, {
    ...submit,
    draft: {
      ...submit.draft,
      required: 1,
      updates: [
        ...submit.draft.updates,
        {
          id: next.record.id,
          version: next.record.version,
          values: { code: 'taken' },
        },
      ],
    },
  });
  t.is((await run(a, save(randomUUID(), { code: 'taken' }))).status, 'ok');
  t.is((await act(b, decision(request.revision))).state, 'failed');
  t.is((await get()).state, 'failed');
  for (const record of [row, next.record]) {
    const history = await changes(a, { id: record.id });
    if (history.status !== 'page') throw new Error('Missing history');
    t.is(history.events.length, 1);
  }
});

test('structured records approval expires while clients are away and retires its notices with the audit', async t => {
  const { a, b, submit, act, get, ask, db, workspaceId, decision } =
    await approvalFixture(t);
  const request = await act(a, submit);
  await db.$executeRaw`UPDATE extension_record_approvals SET expires_at=now()-interval '1 minute'
    WHERE workspace_id=${workspaceId} AND request_id=${request.id}::uuid`;
  const worker = new ExtensionMaintenance(db, app.get(RecordTickets));
  await worker.sweep();
  await worker.sweep();
  t.is((await get(b)).state, 'expired');
  t.deepEqual(
    await ask(b, {
      action: 'approval-plan',
      change: decision(request.revision),
    }),
    { status: 'error', code: 'stale' }
  );
  const updates = await ask(b, { action: 'approval-updates', first: 10 });
  if (updates.status !== 'updates') throw new Error('Missing expiry notice');
  t.deepEqual(
    updates.items.map(i => i.kind),
    ['expired', 'submit']
  );
  await db.$executeRaw`UPDATE extension_record_approvals SET updated_at=now()-interval '91 days'
    WHERE workspace_id=${workspaceId} AND request_id=${request.id}::uuid`;
  await worker.sweep();
  t.deepEqual(await ask(b, { action: 'approval-updates', first: 10 }), {
    status: 'updates',
    items: [],
  });
});

test('typed relationships serialize competing owners, protect deletion and hide restricted inverse links', async t => {
  const {
    a,
    b,
    other,
    scope,
    member,
    lease,
    enroll,
    prepare,
    run,
    save,
    policy,
    remove,
  } = await recordFixture(t, false, false, false, true);
  const initial = await enroll();
  t.deepEqual(await run(a, prepare), { status: 'ready' });
  const send = async (
    client: SocketIOClient,
    task: object,
    review?: unknown
  ) => {
    const common = {
      ...scope,
      ...(client === b ? { accountId: member.user.id } : {}),
      type: 'entry',
      version: 1,
      authority: await lease(client),
      task,
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.edges.apply', {
            ...common,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.edges', common)
        ).result;
  };
  const create = async (code: string) => {
    const value = await run(a, save(randomUUID(), { code }));
    if (value.status !== 'ok') throw new Error('Missing endpoint');
    return value.record;
  };
  const first = await create('first');
  const second = await create('second');
  const target = await create('target');
  const record = (id: string) => ({ kind: 'record', type: 'entry', id });
  const link = (id: string) => ({
    operation: 'link',
    value: { key: 'owns', from: record(id), to: record(target.id) },
  });
  const plan = (change: object) => ({ action: 'plan', changes: [change] });
  const commit = (change: object) => ({ action: 'commit', changes: [change] });
  const inverse = {
    action: 'list',
    selector: { key: 'owns', side: 'to', endpoint: record(target.id) },
  };
  const left = link(first.id),
    right = link(second.id);
  const stale = { status: 'error', code: 'stale' };
  const forbidden = { status: 'error', code: 'permission_denied' };
  const conflict = { status: 'error', code: 'conflict' };
  t.deepEqual(await send(b, plan(left)), forbidden);
  t.deepEqual(await send(a, plan(link(randomUUID()))), {
    status: 'error',
    code: 'not_found',
  });
  const foreign = await send(a, plan(left));
  if (foreign.status !== 'review')
    throw new Error('Could not review ' + JSON.stringify(foreign));
  t.deepEqual(await send(other, commit(left), foreign.review), stale);
  const one = await send(a, plan(left)),
    two = await send(other, plan(right));
  if (one.status !== 'review' || two.status !== 'review')
    throw new Error('Could not review links');
  const results = await Promise.all([
    send(a, commit(left), one.review),
    send(other, commit(right), two.review),
  ]);
  const won = results.find(item => item.status === 'applied');
  if (!won || won.status !== 'applied')
    throw new Error('No approved link ' + JSON.stringify(results));
  t.deepEqual(
    results.find(item => item.status === 'error'),
    conflict
  );
  const [edge] = won.edges;
  const visible = { status: 'edges', edges: [edge] };
  t.deepEqual(await send(b, inverse), visible);
  t.deepEqual(await send(a, { action: 'export' }), visible);
  t.deepEqual(await send(b, { action: 'export' }), forbidden);
  t.deepEqual(await remove(a, target.id, target.version), conflict);
  if (edge.from.kind !== 'record') throw new Error('Unexpected endpoint');
  const sourceId = edge.from.id;
  const owner = sourceId === first.id ? first : second;
  t.deepEqual(await remove(a, sourceId, owner.version), conflict);
  const unlink = { operation: 'unlink', value: edge };
  const pending = await send(a, plan(unlink));
  if (pending.status !== 'review') throw new Error('No removal review');
  await enroll(initial.policyVersion, {
    policy: {
      ...policy,
      restrictions: [{ type: 'entry', record: sourceId, roles: ['owner'] }],
    },
  });
  t.deepEqual(await send(b, inverse), { status: 'edges', edges: [] });
  t.deepEqual(
    await send(b, {
      action: 'list',
      selector: { key: 'owns', side: 'from', endpoint: record(sourceId) },
    }),
    forbidden
  );
  t.deepEqual(await send(a, inverse), visible);
  t.deepEqual(await send(a, commit(unlink), pending.review), stale);
  const fresh = await send(a, plan(unlink));
  if (fresh.status !== 'review') throw new Error('No fresh review');
  t.deepEqual(await send(a, commit(unlink), fresh.review), won);
  t.deepEqual(await send(a, inverse), { status: 'edges', edges: [] });
  t.deepEqual(await send(a, plan(unlink)), stale);
  t.is((await remove(a, target.id, target.version)).status, 'review');
});

test('structured records approval excludes revoked and changed targets from open quotas without erasing their audit', async t => {
  const {
    a,
    submit,
    db,
    workspaceId: w,
    act,
    ask,
    row,
    run,
    save,
    enrollment,
    enroll,
    policy,
  } = await approvalFixture(t);
  const fill = async (id: string) => {
    await db.$executeRaw`
      WITH inserted AS (
        INSERT INTO extension_record_approvals
          (workspace_id,extension_id,type_id,request_id,requester_id,enrollment_id,
           policy_version,permission_generation,schema_version,revision,revision_number,status,expires_at)
        SELECT workspace_id,extension_id,type_id,gen_random_uuid(),requester_id,enrollment_id,
           policy_version,permission_generation,schema_version,gen_random_uuid(),1,status,expires_at
        FROM extension_record_approvals CROSS JOIN generate_series(1,63)
        WHERE workspace_id=${w} AND request_id=${id}::uuid
        RETURNING workspace_id,extension_id,type_id,request_id,revision
      )
      INSERT INTO extension_record_proposals(workspace_id,extension_id,type_id,request_id,revision,draft)
      SELECT i.workspace_id,i.extension_id,i.type_id,i.request_id,i.revision,p.draft FROM inserted i
        CROSS JOIN extension_record_proposals p
        WHERE p.workspace_id=${w} AND p.request_id=${id}::uuid`;
  };
  const full = { status: 'error', code: 'limit' };
  const first = await act(a, submit);
  await fill(first.id);
  t.deepEqual(
    await ask(a, {
      action: 'approval-plan',
      change: { ...submit, id: randomUUID() },
    }),
    full
  );
  t.is(
    (await act(a, { ...submit, kind: 'revise', revision: first.revision }))
      .state,
    'pending'
  );
  const current = await run(a, save(row.id, { estimate: 8 }, row.version));
  if (current.status !== 'ok') throw new Error('Missing edited target');
  const replacement = {
    ...submit,
    id: randomUUID(),
    draft: {
      ...submit.draft,
      updates: [
        { ...submit.draft.updates[0], version: current.record.version },
      ],
    },
  };
  const second = await act(a, replacement);
  await fill(second.id);
  t.deepEqual(
    await ask(a, {
      action: 'approval-plan',
      change: { ...replacement, id: randomUUID() },
    }),
    full
  );
  await enroll(enrollment.policyVersion, { policy });
  t.deepEqual(await ask(a, { action: 'approval-pending', first: 1 }), {
    status: 'pending',
    items: [],
  });
  t.is((await act(a, { ...replacement, id: randomUUID() })).state, 'pending');
  const [retained] = await db.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS n FROM extension_record_decisions WHERE workspace_id=${w}
    AND request_id IN (${first.id}::uuid,${second.id}::uuid)`;
  t.is(retained.n, 3);
});

async function enrollFixture(
  s: Awaited<ReturnType<typeof recordFixture>>,
  scoped: boolean
) {
  if (scoped)
    Object.assign(s.schema, {
      scope: { field: 'zone' },
      fields: [
        ...s.schema.fields,
        { key: 'zone', kind: 'text', required: true },
      ],
    });
  return scoped
    ? await s.enroll(null, {
        policy: {
          ...s.policy,
          scopes: [
            { key: 'north', bindings: [{ role: 'owner', native: 'admin' }] },
            { key: 'closed', bindings: [] },
          ],
        },
      })
    : await s.enroll();
}

export async function jobFixture(
  t: ExecutionContext,
  checks: RuleProfile = false,
  scoped = false
) {
  const s = await recordFixture(t, false, checks);
  const enrollment = await enrollFixture(s, scoped);
  t.deepEqual(await s.run(s.a, s.prepare), { status: 'ready' });
  const call = async (
    client: SocketIOClient,
    task: object,
    review?: unknown
  ) => {
    const identity = {
      ...s.scope,
      type: s.schema.type,
      version: s.schema.version,
      accountId: client === s.b ? s.member.user.id : s.owner.user.id,
      authority: await s.lease(client),
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.jobs.apply', {
            ...identity,
            task,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.jobs', {
            ...identity,
            task,
          })
        ).result;
  };
  const schedule = (steps: object[], options: object = {}) => ({
    kind: 'schedule',
    id: randomUUID(),
    draft: {
      version: 1,
      startAt: Date.now() - 10000,
      expiresAt: Date.now() + 3600000,
      timeZone: 'Asia/Tehran',
      attempts: 3,
      missed: 'latest',
      steps,
      ...options,
    },
  });
  const review = async (change: object, user = s.a) =>
    call(user, { action: 'job-plan', change });
  const apply = async (change: object, ticket: object, user = s.a) =>
    call(user, { action: 'job-apply', change }, ticket);
  const change = async (command: object) => {
    const plan = await review(command);
    if (plan.status !== 'review')
      throw new Error('Review refused ' + JSON.stringify(plan));
    const result = await apply(command, plan.review);
    if (result.status !== 'saved')
      throw new Error('Apply refused ' + JSON.stringify(result));
    return result.schedule;
  };
  const runs = async (id: string) => {
    const result = await call(s.a, { action: 'job-runs', id, first: 12 });
    if (result.status !== 'runs')
      throw new Error('Could not inspect jobs ' + JSON.stringify(result));
    return result;
  };
  const worker = () =>
    new ExtensionJobWorker(
      s.db,
      app.get(ExtensionAuthority),
      app.get(ExtensionRecords),
      app.get(RecordConnections)
    );
  const claim = async () => {
    const result = await claimJob(s.db);
    if (!result) throw new Error('Missing job claim');
    return result;
  };
  return {
    ...s,
    reviewJob: review,
    applyJob: apply,
    schedule,
    runChange: change,
    runs,
    worker,
    claim,
    jobCall: call,
    enrollment,
  };
}

registerWorkerPlanCases(jobFixture);
registerDeliveryCases(deliveryFixture);
registerNativePushCases(deliveryFixture, () => app);
registerPersistentSubmissions(submissionFixture);
registerConnectionCases(deliveryFixture, checkpointFixture);

test('structured records jobs require an administrator and exact review, scope listings, pause and resume and cancel safely', async t => {
  const s = await jobFixture(t);
  const create = s.schedule([{ kind: 'create', values: { code: 'first' } }]);
  t.deepEqual(await s.reviewJob(create, s.b), {
    status: 'error',
    code: 'permission_denied',
  });
  const plan = await s.reviewJob(create);
  if (plan.status !== 'review') throw new Error('Expected review');
  t.deepEqual(await s.applyJob({ ...create, id: randomUUID() }, plan.review), {
    status: 'error',
    code: 'stale',
  });
  t.deepEqual(await s.applyJob(create, plan.review), {
    status: 'error',
    code: 'stale',
  });
  const before = await s.jobCall(s.a, { action: 'schedules', first: 10 });
  t.deepEqual(before, { status: 'schedules', items: [] });
  const active = await s.runChange(create);
  t.is(active.owner, s.owner.user.id);
  t.is(active.state, 'active');
  const pause = { kind: 'pause', id: active.id, revision: active.revision };
  const paused = await s.runChange(pause);
  t.is(paused.state, 'paused');
  t.false(await scheduleDue(s.db));
  t.deepEqual(await s.reviewJob(pause), { status: 'error', code: 'stale' });
  const resumed = await s.runChange({
    kind: 'resume',
    id: active.id,
    revision: paused.revision,
  });
  t.is(resumed.state, 'active');
  t.true(await scheduleDue(s.db));
  const held = await s.claim();
  const cancelled = await s.runChange({
    kind: 'cancel',
    id: active.id,
    revision: resumed.revision,
  });
  t.is(cancelled.state, 'cancelled');
  await s.worker().execute(held);
  const tasks = await s.runs(active.id);
  t.is(tasks.items[0].state, 'cancelled');
  t.deepEqual(
    tasks.items[0].history.map(event => event.action),
    ['claim', 'cancel']
  );
  t.deepEqual(
    await s.db
      .$queryRaw`SELECT 1 FROM extension_record_events WHERE workspace_id=${s.workspaceId}`,
    []
  );
});

test('structured records jobs survive all clients closing, concurrent schedulers, worker loss and duplicate delivery', async t => {
  const s = await jobFixture(t);
  const steps = [
    { kind: 'create', values: { code: 'once', estimate: 7 } },
    { kind: 'notify', from: 0 },
  ];
  const active = await s.runChange(s.schedule(steps));
  for (const client of [s.a, s.b, s.c, s.other]) client.disconnect();
  const due = await Promise.all([scheduleDue(s.db), scheduleDue(s.db)]);
  t.is(due.filter(Boolean).length, 1);
  await s.db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM extension_schedules WHERE id=${active.id}::uuid FOR UPDATE`;
    t.is(await claimJob(s.db), undefined);
  });
  const claims = await Promise.all([claimJob(s.db), claimJob(s.db)]);
  t.is(claims.filter(Boolean).length, 1);
  const original = claims.find(c => !!c);
  if (!original) throw new Error('No claim');
  await s.db
    .$executeRaw`UPDATE extension_jobs SET available_at=now()-interval '1 minute' WHERE id=${original.job}::uuid`;
  const replacement = await s.claim();
  t.is(original.job, replacement.job);
  t.not(original.lease, replacement.lease);
  const fresh = s.worker();
  await Promise.all([
    fresh.execute(replacement),
    s.worker().execute(original),
    s.worker().execute(replacement),
  ]);
  await s.worker().execute(replacement);
  const [saved] = await s.db.$queryRaw<
    {
      state: string;
      attempts: number;
      effects: bigint;
      rows: bigint;
      changes: bigint;
      receipts: bigint;
      audits: bigint;
    }[]
  >`SELECT state,attempts,
    (SELECT count(*) FROM extension_job_effects WHERE job_id=j.id) AS effects,
    (SELECT count(*) FROM extension_records WHERE workspace_id=${s.workspaceId}) AS rows,
    (SELECT count(*) FROM extension_record_events WHERE operation_id=j.operation_id AND origin_id=j.schedule_id) AS changes,
    (SELECT count(*) FROM extension_record_receipts WHERE retry_key=j.id AND operation_id=j.operation_id) AS receipts,
    (SELECT count(*) FROM extension_record_audit WHERE operation_id=j.operation_id) AS audits
    FROM extension_jobs j WHERE schedule_id=${active.id}::uuid`;
  t.deepEqual(saved, {
    state: 'completed',
    attempts: 2,
    effects: 1n,
    rows: 1n,
    changes: 1n,
    receipts: 1n,
    audits: 1n,
  });
});

test('structured records jobs check lookups, field mapping, conditions and transitions at execution and roll back every effect', async t => {
  const s = await jobFixture(t, true);
  const id = randomUUID();
  const parent = await s.run(
    s.a,
    s.save(id, { code: 'source', phase: 'a', estimate: 3, private: 'optional' })
  );
  if (parent.status !== 'ok') throw new Error('Missing target');
  const read = {
    kind: 'lookup',
    id,
    fields: ['phase', 'estimate', 'private'],
    when: [{ field: 'phase', equals: 'a' }],
  };
  const copy = {
    kind: 'create',
    values: { code: 'mapped', phase: 'a' },
    map: [
      { from: 0, field: 'estimate', into: 'estimate' },
      { from: 0, field: 'private', into: 'private' },
    ],
  };
  const first = await s.runChange(s.schedule([read, copy]));
  await s.worker().drain();
  const run = await s.runs(first.id);
  t.is(run.items[0].state, 'completed');
  const [copied] = await s.db.$queryRaw<
    { estimate: string }[]
  >`SELECT fields->>'estimate' AS estimate FROM extension_records WHERE workspace_id=${s.workspaceId} AND fields->>'code'='mapped'`;
  t.is(copied.estimate, '3');
  const skipped = await s.runChange(
    s.schedule([read, { ...copy, values: { code: 'skip', phase: 'a' } }])
  );
  const pending = await s.runChange(
    s.schedule([
      { kind: 'create', values: { code: 'early', phase: 'a' } },
      {
        kind: 'create',
        values: { code: 'dependent', phase: 'a', related: id },
      },
      { kind: 'notify', from: 0 },
    ])
  );
  const change = await s.run(
    s.a,
    s.save(
      id,
      { phase: 'b', estimate: 4, private: null },
      parent.record.version
    )
  );
  t.is(change.status, 'ok');
  await s.worker().drain();
  t.is((await s.runs(skipped.id)).items[0].state, 'skipped');
  const failed = (await s.runs(pending.id)).items[0];
  t.is(failed.state, 'failed');
  t.is(failed.reason, 'invalid');
  const partial = await s.db
    .$queryRaw`SELECT 1 FROM extension_records WHERE workspace_id=${s.workspaceId} AND fields->>'code' IN ('skip','early','dependent')`;
  t.deepEqual(partial, []);
  t.deepEqual(
    await s.db
      .$queryRaw`SELECT 1 FROM extension_job_effects WHERE job_id=${failed.id}::uuid`,
    []
  );
});

test('Z18 queue summaries count only visible work for the approved owner and schedule', async t => {
  const s = await jobFixture(t);
  const target = await s.runChange(
    s.schedule([{ kind: 'create', values: { code: 'queued' } }], {
      attempts: 2,
    })
  );
  const idle = await s.runChange(
    s.schedule([{ kind: 'create', values: { code: 'later' } }], {
      startAt: Date.now() + 1800000,
    })
  );
  const query = async (id: string) => {
    const result = await s.jobCall(s.a, {
      action: 'job-runs',
      id,
      first: 1,
      summary: true,
    });
    if (result.status !== 'runs' || !result.summary)
      throw new Error('Queue summary unavailable');
    return result.summary;
  };
  const zero = {
    waiting: 0,
    running: 0,
    retrying: 0,
    failed: 0,
    oldestReadyMs: 0,
  };
  t.deepEqual(await query(target.id), zero);
  t.true(await scheduleDue(s.db));
  const pending = await query(target.id);
  t.deepEqual({ ...pending, oldestReadyMs: 0 }, { ...zero, waiting: 1 });
  t.true(pending.oldestReadyMs >= 0);
  t.deepEqual(await query(idle.id), zero);
  t.deepEqual(
    await s.jobCall(s.b, {
      action: 'job-runs',
      id: target.id,
      first: 1,
      summary: true,
    }),
    { status: 'error', code: 'permission_denied' }
  );
  t.false('summary' in (await s.runs(target.id)));
  const held = await s.claim();
  t.deepEqual(await query(target.id), { ...zero, running: 1 });
  await s.db.$transaction(async tx => {
    const current = await lockedClaim(tx, held);
    if (!current) throw new Error('Lost claim');
    await finishJob(tx, current.row, current.job, 'unavailable');
  });
  t.deepEqual(await query(target.id), { ...zero, waiting: 1, retrying: 1 });
  await s.db
    .$executeRaw`UPDATE extension_jobs SET available_at=now()-interval '1 minute' WHERE id=${held.job}::uuid`;
  t.true((await query(target.id)).oldestReadyMs >= 60000);
  t.is((await s.claim()).job, held.job);
  await s.db
    .$executeRaw`UPDATE extension_jobs SET available_at=now()-interval '1 minute' WHERE id=${held.job}::uuid`;
  t.is(await claimJob(s.db), null);
  t.deepEqual(await query(target.id), { ...zero, failed: 1 });
  t.deepEqual(await query(idle.id), zero);
  // Alternate which request goes first. Each includes the normal scoped
  // connection and history request, with the same page size and schedule.
  const timings = { basic: [] as number[], summary: [] as number[] };
  for (let i = 0; i < 10; i++) {
    for (const summary of [i % 2 === 0, i % 2 !== 0]) {
      const then = performance.now();
      const page = await s.jobCall(s.a, {
        action: 'job-runs',
        id: target.id,
        first: 1,
        ...(summary ? { summary: true } : {}),
      });
      timings[summary ? 'summary' : 'basic'].push(performance.now() - then);
      if (page.status !== 'runs') throw new Error('No job page');
      t.is(page.items[0].state, 'failed');
      t.is(!!page.summary, summary);
    }
  }
  t.log('Z18.timing', JSON.stringify(timings));
});

test('structured records jobs expire claims, cap retries, audit a manual replay and stop on revocation', async t => {
  const s = await jobFixture(t);
  const plan = s.schedule([{ kind: 'create', values: { code: 'retry' } }], {
    attempts: 1,
  });
  const row = await s.runChange(plan);
  t.true(await scheduleDue(s.db));
  const hold = await s.claim();
  await s.db
    .$executeRaw`UPDATE extension_jobs SET available_at=now()-interval '1 minute' WHERE id=${hold.job}::uuid`;
  t.is(await claimJob(s.db), null);
  const ended = (await s.runs(row.id)).items[0];
  t.is(ended.state, 'failed');
  t.is(ended.reason, 'abandoned');
  const replay = await s.runChange({
    kind: 'retry',
    job: hold.job,
    id: row.id,
    revision: row.revision,
  });
  t.not(row.revision, replay.revision);
  await s.worker().drain();
  const saved = (await s.runs(row.id)).items[0];
  t.is(saved.state, 'completed');
  t.is(saved.attempts, 2);
  t.deepEqual(
    saved.history.map(item => item.action),
    ['claim', 'abandoned', 'fail', 'replay', 'claim', 'complete']
  );
  const other = await s.runChange(
    s.schedule([{ kind: 'create', values: { code: 'blocked' } }])
  );
  t.true(await scheduleDue(s.db));
  const waiting = await s.claim();
  await s.enroll(s.enrollment.policyVersion, {
    policy: { ...s.policy, enabled: false },
  });
  await s.worker().execute(waiting);
  const [revoked] = await s.db.$queryRaw<
    { state: string }[]
  >`SELECT state FROM extension_schedules WHERE id=${other.id}::uuid`;
  t.is(revoked.state, 'revoked');
  t.deepEqual(
    await s.db
      .$queryRaw`SELECT 1 FROM extension_records WHERE workspace_id=${s.workspaceId} AND fields->>'code'='blocked'`,
    []
  );
});

async function connectionFixture(
  t: ExecutionContext,
  checks: RuleProfile = false,
  scoped = false
) {
  const s = await recordFixture(t, false, checks);
  const enrollment = await enrollFixture(s, scoped);
  await s.run(s.a, s.prepare);
  const dir = await mkdtemp(resolve(tmpdir(), 'record-connections-'));
  const path = resolve(dir, 'private.json');
  const previous = process.env.AFFINE_RECORD_CONNECTIONS_FILE;
  process.env.AFFINE_RECORD_CONNECTIONS_FILE = path;
  t.teardown(async () => {
    if (previous === undefined)
      delete process.env.AFFINE_RECORD_CONNECTIONS_FILE;
    else process.env.AFFINE_RECORD_CONNECTIONS_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const id = randomUUID();
  const profile = {
    id,
    workspaceId: s.workspaceId,
    ownerId: s.owner.user.id,
    extensionId: s.scope.extensionId,
    type: 'entry',
    service: 'Synthetic gateway',
    account: 'Fixture',
    expiresAt: Date.now() + 7200000,
    receive: {
      fields: checks ? ['code', 'phase', 'estimate'] : ['code', 'estimate'],
      key: randomBytes(32).toString('hex'),
    },
    send: {
      fields: ['estimate'],
      url: 'https://records.qa.invalid/private-route',
      key: randomBytes(32).toString('hex'),
    },
  };
  const write = async (profiles: object[] = [profile]) => {
    await writeFile(path, JSON.stringify({ version: 1, profiles }), {
      mode: 0o600,
    });
  };
  await write();
  const link = {
    id,
    action: 'link',
    expiresAt: Date.now() + 3600000,
    receive: [...profile.receive.fields],
    send: ['estimate'],
  };
  const request = async (task: object, review?: unknown, client = s.a) => {
    const req = {
      ...s.scope,
      ...(client === s.b ? { accountId: s.member.user.id } : {}),
      type: 'entry',
      version: 1,
      authority: await s.lease(client),
      task,
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.connection.apply', {
            ...req,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.connection', req)
        ).result;
  };
  const plan = async (step: object) => {
    const result = await request({ action: 'connection-plan', step });
    if (result.status !== 'review')
      throw new Error(
        'Review refused: ' +
          result.status +
          ('code' in result ? ' ' + result.code : '')
      );
    return result;
  };
  const apply = (step: object, review: unknown) =>
    request({ action: 'connection-apply', step }, review);
  const act = async (step: object) => {
    const result = await apply(step, (await plan(step)).review);
    if (result.status !== 'saved')
      throw new Error('Change refused: ' + result.status);
    return result.connection;
  };
  const state = async () => {
    const result = await request({ action: 'connection-list' });
    if (result.status !== 'list') throw new Error('No list');
    return result.items[0];
  };
  const post = (
    revision: string,
    input: object,
    opts: { time?: number; key?: string; body?: string } = {}
  ) => {
    const time = String(opts.time ?? Date.now());
    const raw = JSON.stringify(input);
    const signature = createHmac(
      'sha256',
      Buffer.from(opts.key ?? profile.receive.key, 'hex')
    )
      .update(['v1', 'in', id, revision, time, ''].join('\n'))
      .update(raw)
      .digest('hex');
    return app
      .POST('/api/extension-events/' + id)
      .unset('Cookie')
      .unset('x-affine-csrf-token')
      .set('content-type', 'application/json')
      .set('x-affine-connection-revision', revision)
      .set('x-affine-timestamp', time)
      .set('x-affine-signature', signature)
      .send(opts.body ?? raw);
  };
  return {
    ...s,
    incomingRequest: () =>
      app
        .POST('/api/extension-events/' + id)
        .unset('Cookie')
        .unset('x-affine-csrf-token')
        .set('content-type', 'application/json'),
    profile,
    write,
    path,
    id,
    link,
    plan,
    apply,
    act,
    request,
    state,
    post,
    enrollment,
  };
}

test('record connections require a private file, real owner, approved fields and single-use review', async t => {
  const {
    request,
    path,
    b,
    profile,
    write,
    id,
    plan,
    link,
    apply,
    state,
    act,
    db,
  } = await connectionFixture(t);
  const available = { action: 'connection-available' };
  const refused = { status: 'error', code: 'permission_denied' };
  await chmod(path, 0o644);
  t.deepEqual(await request(available), {
    status: 'error',
    code: 'unavailable',
  });
  await chmod(path, 0o600);
  await write([
    {
      ...profile,
      send: { ...profile.send, url: 'http://records.qa.invalid/data' },
    },
  ]);
  t.deepEqual(await request(available), {
    status: 'error',
    code: 'unavailable',
  });
  await write([{ ...profile, workspaceId: randomUUID() }]);
  t.deepEqual(await request(available), { status: 'available', profiles: [] });
  await write();
  t.deepEqual(await request(available, undefined, b), refused);
  const result = await request(available);
  if (result.status !== 'available')
    throw new Error('Missing configured account');
  t.is(result.profiles.length, 1);
  t.is(result.profiles[0].origin, 'https://records.qa.invalid');
  for (const fields of [
    { send: ['private'] },
    { receive: ['estimate'] },
    { send: [], receive: [] },
  ])
    t.deepEqual(
      await request({
        action: 'connection-plan',
        step: { ...link, ...fields },
      }),
      refused
    );
  const old = await plan(link);
  profile.send.key = randomBytes(32).toString('hex');
  await write();
  t.deepEqual(await apply(link, old.review), {
    status: 'error',
    code: 'stale',
  });
  const prepared = await plan(link);
  const saved = await apply(link, prepared.review);
  if (saved.status !== 'saved') throw new Error('Missing approval');
  t.is(saved.connection.state, 'active');
  t.deepEqual(await apply(link, prepared.review), {
    status: 'error',
    code: 'stale',
  });
  t.deepEqual(await state(), saved.connection);
  const [stamp] = await db.$queryRaw<{ data: string }[]>`
    SELECT row_to_json(c)::text AS data FROM extension_record_connections c WHERE connection_id=${id}::uuid`;
  const snapshot = JSON.stringify([result, old, prepared, saved, stamp]);
  for (const forbidden of [
    profile.send.key,
    profile.receive.key,
    'private-route',
    path,
  ])
    t.false(snapshot.includes(forbidden));
  profile.receive.key = randomBytes(32).toString('hex');
  await write();
  t.is((await state()).state, 'renewal_required');
  const renewed = await act({
    ...link,
    action: 'renew',
    revision: saved.connection.revision,
    send: [],
  });
  t.not(renewed.revision, saved.connection.revision);
  t.is(renewed.origin, undefined);
  await write([]);
  t.is((await state()).state, 'unavailable');
  t.is(
    (await act({ action: 'revoke', id, revision: renewed.revision })).state,
    'revoked'
  );
  t.is((await state()).state, 'revoked');
});

test('record connections Z13 rotate one of two profiles, narrow consent and process one replay with the clients closed', async t => {
  const s = await connectionFixture(t);
  const { profile, link, id, write, request, act, post } = s;
  const second = {
    ...profile,
    service: 'Outbound only',
    account: 'Different',
    id: randomUUID(),
    receive: undefined,
    send: { ...profile.send, key: randomBytes(32).toString('hex') },
  };
  await write([profile, second]);
  const visible = await request({ action: 'connection-available' });
  if (visible.status !== 'available') throw new Error('No profiles');
  t.is(visible.profiles.length, 2);
  t.deepEqual(visible.profiles.find(p => p.id === second.id)?.receive, []);
  const a = await act(link);
  const b = await act({ ...link, id: second.id, receive: [] });
  const state = async () => {
    const current = await request({ action: 'connection-list' });
    if (current.status !== 'list') throw new Error('No connection states');
    t.is(current.items.find(p => p.id === b.id)?.state, 'active');
    return current.items.find(p => p.id === id);
  };
  await write([{ ...profile, expiresAt: Date.now() - 1 }, second]);
  t.is((await state())?.state, 'expired');
  const event = {
    eventId: createRetryKey(),
    sequence: 1,
    values: { code: 'resumed' },
  };
  t.is((await post(a.revision, event)).status, 403);
  const previous = profile.receive.key;
  profile.receive = { fields: ['code'], key: randomBytes(32).toString('hex') };
  await write([profile, second]);
  t.is((await state())?.state, 'renewal_required');
  const renew = { ...link, action: 'renew', revision: a.revision };
  t.deepEqual(await request({ action: 'connection-plan', step: renew }), {
    status: 'error',
    code: 'permission_denied',
  });
  const narrow = { ...renew, receive: ['code'], send: [] };
  const reviews = await Promise.all([s.plan(narrow), s.plan(narrow)]);
  const results = await Promise.all(
    reviews.map(r => s.apply(narrow, r.review))
  );
  t.deepEqual(results.map(r => r.status).sort(), ['error', 'saved']);
  const renewed = await state();
  if (renewed?.state !== 'active') throw new Error('Renewal did not commit');
  t.not(renewed.revision, a.revision);
  const publicData = JSON.stringify([visible, results, renewed]);
  for (const secret of [
    previous,
    profile.receive.key,
    profile.send.key,
    second.send.key,
    'private-route',
  ]) {
    t.false(publicData.includes(secret));
  }
  for (const socket of [s.a, s.b, s.c, s.other]) socket.disconnect();
  t.is((await post(renewed.revision, event, { key: previous })).status, 401);
  t.is((await post(a.revision, event)).status, 403);
  t.is(
    (
      await post(renewed.revision, {
        ...event,
        values: { code: 'forbidden', estimate: 7 },
      })
    ).status,
    403
  );
  const replies = await Promise.all([
    post(renewed.revision, event),
    post(renewed.revision, event),
  ]);
  // Either request can win. Require two successful responses and one effect.
  t.deepEqual(
    replies.map(r => r.status),
    [200, 200]
  );
  t.deepEqual(
    replies.map(r => r.body.status).sort((a, b) => a.localeCompare(b)),
    ['accepted', 'duplicate']
  );
  s.a.connect();
  await waitForConnect(s.a);
  t.is((await state())?.next, 2);
  await act({ id, action: 'revoke', revision: renewed.revision });
  t.is((await post(renewed.revision, event)).status, 403);
  t.is((await state())?.state, 'revoked');
  const history = await s.changes(s.a);
  if (history.status !== 'page') throw new Error('No events');
  t.is(history.events.length, 1);
});

test('record connections authenticate exact incoming bytes and route only approved fields in the current scope', async t => {
  const {
    act,
    post,
    link,
    state,
    profile,
    enrollment,
    enroll,
    policy,
    changes,
    a,
  } = await connectionFixture(t);
  const { revision } = await act(link);
  const event = {
    eventId: createRetryKey(),
    sequence: 1,
    values: { code: 'first' },
  };
  t.is((await post(revision, event, { key: profile.send.key })).status, 401);
  t.is(
    (await post(revision, event, { time: Date.now() - 400000 })).status,
    401
  );
  t.is(
    (await post(revision, event, { body: JSON.stringify(event) + ' ' })).status,
    401
  );
  t.is(
    (
      await post(revision, {
        ...event,
        eventId: createRetryKey(Date.now() - 32 * 86400000),
      })
    ).status,
    422
  );
  t.is(
    (await post(revision, { ...event, workspaceId: randomUUID() })).status,
    422
  );
  t.is(
    (
      await post(revision, {
        ...event,
        values: { code: 'first', private: 'excluded' },
      })
    ).status,
    403
  );
  t.is(
    (await post(revision, { ...event, values: { estimate: 2 } })).status,
    422
  );
  t.is((await state()).next, 1);
  const renewed = await act({ ...link, action: 'renew', revision });
  t.is((await post(revision, event)).status, 403);
  await enroll(enrollment.policyVersion, { policy });
  t.is((await state()).state, 'renewal_required');
  t.is((await post(renewed.revision, event)).status, 403);
  const history = await changes(a);
  if (history.status !== 'page') throw new Error('No history');
  t.is(history.events.length, 0);
});

test('record connections serialize replay, reconcile gaps and keep ordered receipts with the actual record writes', async t => {
  const { id, act, post, link, state, a, owner, request, changes, db } =
    await connectionFixture(t);
  const { revision } = await act(link);
  const event = {
    eventId: createRetryKey(),
    sequence: 1,
    values: { code: 'first', estimate: 7 },
  };
  const third = {
    eventId: createRetryKey(),
    sequence: 3,
    values: { code: 'third' },
  };
  const [left, right] = await Promise.all([
    post(revision, event),
    post(revision, event),
  ]);
  t.deepEqual([left.status, right.status], [200, 200]);
  t.deepEqual(
    [left.body.status, right.body.status].sort((a, b) => a.localeCompare(b)),
    ['accepted', 'duplicate']
  );
  t.deepEqual(
    (await post(revision, { ...event, values: { estimate: 7, code: 'first' } }))
      .body,
    { status: 'duplicate', next: 2 }
  );
  t.deepEqual(
    (await post(revision, { ...event, values: { code: 'edited' } })).body,
    { status: 'conflict', next: 2 }
  );
  t.deepEqual((await post(revision, { ...event, sequence: 2 })).body, {
    status: 'conflict',
    next: 2,
  });
  t.deepEqual((await post(revision, third)).body, { status: 'gap', next: 2 });
  t.is((await state()).next, 2);
  const second = {
    eventId: createRetryKey(),
    sequence: 2,
    values: { code: 'second' },
  };
  t.deepEqual((await post(revision, second)).body, {
    status: 'accepted',
    next: 3,
  });
  t.deepEqual((await post(revision, third)).body, {
    status: 'accepted',
    next: 4,
  });
  const receipts = { id, action: 'connection-receipts', first: 2 };
  const page = await request(receipts);
  if (page.status !== 'receipts') throw new Error('Receipts unavailable');
  t.deepEqual(
    page.items.map(row => row.eventId),
    [third.eventId, second.eventId]
  );
  t.is(page.next, 2);
  const last = await request({ ...receipts, before: page.next });
  if (last.status !== 'receipts') throw new Error('Cannot continue receipts');
  t.deepEqual(
    last.items.map(row => row.eventId),
    [event.eventId]
  );
  t.is(last.next, undefined);
  const history = await changes(a);
  if (history.status !== 'page') throw new Error('Missing history');
  t.is(history.events.length, 3);
  t.true(
    history.events.every(
      row => row.actor === owner.user.id && row.origin === id
    )
  );
  await db.$executeRaw`UPDATE extension_incoming_events SET received_at=now()-interval '32 days'
    WHERE connection_id=${id}::uuid`;
  await app.get(ExtensionMaintenance).sweep();
  const [remaining] = await db.$queryRaw<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM extension_incoming_events
    WHERE connection_id=${id}::uuid`;
  t.is(remaining.n, 0);
  t.is((await state()).next, 4);
  t.deepEqual((await post(revision, event)).body, {
    status: 'conflict',
    next: 4,
  });
});

test('record connections sign only reviewed outbound fields, pin the revision and suspend a failing destination', async t => {
  const { act, id, link, profile, state, db } = await connectionFixture(t);
  const { revision } = await act(link);
  const [row] = await db.$queryRaw<{ scope_info: unknown }[]>`
    SELECT scope_info FROM extension_record_connections WHERE connection_id=${id}::uuid`;
  const scope = durableScope.parse(row.scope_info);
  const authority = app.get(ExtensionAuthority);
  const service = app.get(RecordConnections);
  const transport = app.get(ConnectionTransport);
  const send = Sinon.stub(transport, 'post').resolves(true);
  t.teardown(() => send.restore());
  const ref = { id, revision };
  const event = {
    eventId: randomUUID(),
    id: randomUUID(),
    action: 'scheduled' as const,
    at: Date.now(),
    values: { estimate: 30 },
  };
  const run = (
    r = ref,
    values: Record<string, string | number> = event.values
  ) =>
    authority.background(scope, (tx, rights) =>
      service.dispatch(tx, rights, r, { ...event, values })
    );
  const read = await authority.background(scope, (tx, rights) =>
    service.currentDestination(tx, rights, id)
  );
  if (read.status !== 'ok') throw new Error('Missing destination');
  t.deepEqual(read.destination, {
    service: profile.service,
    account: profile.account,
    origin: 'https://records.qa.invalid',
    fields: ['estimate'],
    expiresAt: link.expiresAt,
    revision,
  });
  t.is((await run({ ...ref, revision: randomUUID() })).status, 'error');
  t.is((await run(ref, { private: 'not approved' })).status, 'error');
  t.is(send.callCount, 0);
  t.is((await run()).status, 'sent');
  t.is(send.callCount, 1);
  const [url, headers, body, timeout] = send.firstCall.args;
  t.is(url, profile.send.url);
  t.deepEqual(JSON.parse(body), event);
  t.true(timeout > 0 && timeout <= 2000);
  const mac = createHmac('sha256', Buffer.from(profile.send.key, 'hex'))
    .update(
      ['v1', 'out', id, revision, headers['x-affine-timestamp'], ''].join('\n')
    )
    .update(body)
    .digest('hex');
  t.true(headers['x-affine-signature'] === mac);
  t.truthy((await state()).lastSentAt);
  send.resolves(false);
  t.deepEqual(await run(), { status: 'error', code: 'delivery_failed' });
  t.is(
    (
      await authority.background(scope, (tx, rights) =>
        service.suspend(tx, rights, ref)
      )
    ).status,
    'suspended'
  );
  t.is((await state()).state, 'suspended');
  t.is((await run()).status, 'error');
  t.is(send.callCount, 2);
});

export async function submissionFixture(
  t: ExecutionContext,
  checks: RuleProfile = false,
  configure?: (fixture: Awaited<ReturnType<typeof recordFixture>>) => void
) {
  const s = await recordFixture(t, true, checks);
  configure?.(s);
  const { a, b, member, scope, lease, enroll, run, prepare } = s;
  const initial = await enroll();
  t.deepEqual(await run(a, prepare), { status: 'ready' });
  const send = async (
    client: SocketIOClient,
    task: object,
    review?: unknown
  ) => {
    const input = {
      ...scope,
      ...(client === b ? { accountId: member.user.id } : {}),
      type: 'entry',
      version: 1,
      authority: await lease(client),
      task,
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.submissions.apply', {
            ...input,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.submissions', input)
        ).result;
  };
  const plan = (change: object) => ({ action: 'submission-plan', change });
  const apply = (change: object) => ({ action: 'submission-apply', change });
  const enable = (draft: object = {}) => ({
    action: 'enable',
    draft: {
      type: 'entry',
      fields: ['phase', 'estimate'],
      fixed: { private: 'controlled' },
      audience: 'anonymous',
      limit: 3,
      expiresAt: Date.now() + 600000,
      ...draft,
    },
  });
  const review = async (change: object) => {
    const answer = await send(a, plan(change));
    if (answer.status !== 'review')
      throw new Error('Missing endpoint review ' + JSON.stringify(answer));
    return answer.review;
  };
  const open = async (draft: object = {}) => {
    const change = enable(draft);
    const answer = await send(a, apply(change), await review(change));
    if (answer.status !== 'enabled')
      throw new Error('Missing new endpoint ' + JSON.stringify(answer));
    return answer.item;
  };
  const path = '/api/extension-submissions';
  const post = async (body: object, accepted = false, cookie = '') => {
    const response = await app
      .POST(path)
      .set('x-affine-version', '0.26.7')
      .set('Cookie', cookie)
      .send(body);
    t.is(response.status, accepted ? 202 : 400, JSON.stringify(response.body));
    t.deepEqual(response.body, { accepted });
    t.is(response.headers['cache-control'], 'no-store');
  };
  const delivery = (endpoint: string) => ({
    endpoint,
    deliveryId: randomUUID(),
    fields: { phase: 'a', estimate: 7 },
  });
  return {
    ...s,
    initial,
    send,
    plan,
    apply,
    enable,
    review,
    open,
    post,
    path,
    delivery,
  };
}

test('external submissions create one authorized record and history event through a reviewed write-only HTTP endpoint', async t => {
  const {
    a,
    b,
    other,
    owner,
    send,
    plan,
    apply,
    enable,
    review,
    open,
    post,
    path,
    delivery,
    query,
    changes,
    db,
  } = await submissionFixture(t);
  const list = { action: 'submission-list' };
  const denied = { status: 'error', code: 'permission_denied' };
  const stale = { status: 'error', code: 'stale' };
  t.deepEqual(await send(a, list), { status: 'list', items: [] });
  t.deepEqual(await send(b, list), denied);
  t.deepEqual(await send(b, plan(enable())), denied);
  await post(delivery(randomUUID()));
  for (const fields of [['private'], ['code'], ['asset']])
    t.deepEqual(await send(a, plan(enable({ fields, fixed: {} }))), {
      status: 'error',
      code: 'invalid',
    });
  const pending = enable();
  t.deepEqual(await send(other, apply(pending), await review(pending)), stale);
  t.deepEqual(
    await send(a, apply(enable({ limit: 5 })), await review(pending)),
    stale
  );
  const item = await open({ limit: 1 });
  const { endpoint, version } = item;
  const body = delivery(endpoint);
  t.deepEqual(await send(a, list), { status: 'list', items: [item] });
  const get = await app.GET(path).set('Cookie', '').query({ endpoint });
  t.false(get.status >= 200 && get.status < 300);
  for (const bad of [
    { ...body, workspaceId: randomUUID() },
    { ...body, type: 'private' },
    { ...body, accountId: owner.user.id },
    { ...body, fields: { ...body.fields, code: 'mine' } },
    { ...body, fields: { ...body.fields, private: 'overwrite' } },
    { ...body, fields: { ...body.fields, asset: randomUUID() } },
    { ...body, fields: { phase: 'invalid' } },
    { ...body, fields: { phase: 'A'.repeat(17000) } },
    { ...body, fields: {} },
  ])
    await post(bad);
  await Promise.all([post(body, true), post(body, true)]);
  await post({ ...body, fields: { estimate: 7, phase: 'a' } }, true);
  await post({ ...body, fields: { ...body.fields, estimate: 8 } });
  await post(delivery(endpoint));
  const rows = await query(a);
  if (rows.status !== 'page') throw new Error('No submitted records');
  t.is(rows.total, 1);
  const [row] = rows.items;
  t.is(row.createdBy, owner.user.id);
  t.is(row.values.private, 'controlled');
  t.is(row.values.phase, 'a');
  t.is(row.values.estimate, 7);
  t.true(typeof row.values.code === 'string' && row.values.code.length === 36);
  const history = await changes(a);
  if (history.status !== 'page') throw new Error('No submission history');
  t.is(history.events.length, 1);
  t.is(history.events[0].actor, owner.user.id);
  t.is(history.events[0].id, row.id);
  t.is(history.events[0].action, 'create');
  t.deepEqual(await send(a, list), {
    status: 'list',
    items: [{ ...item, accepted: 1, active: false }],
  });
  const revoke = { action: 'revoke', endpoint, version };
  const approval = await review(revoke);
  t.deepEqual(await send(a, apply(revoke), approval), {
    status: 'revoked',
    endpoint,
  });
  await post(body);
  await post(delivery(endpoint));
  t.deepEqual(await send(a, list), { status: 'list', items: [] });
  const receipts = await db.$queryRaw<
    unknown[]
  >`SELECT 1 FROM extension_submission_receipts WHERE endpoint_id=${endpoint}::uuid`;
  t.is(receipts.length, 0);
  t.deepEqual(await query(a), rows);
});

test('external submissions enforce signed-in and verified invitation audiences, rate windows and policy revocation on every request', async t => {
  const {
    a,
    member,
    open,
    post,
    delivery,
    db,
    query,
    initial,
    enroll,
    policy,
  } = await submissionFixture(t);
  const visitor = await loginWithCookie(app);
  const signed = await open({ audience: 'signed-in' });
  const body = delivery(signed.endpoint);
  await post(body);
  await post(body, true, visitor.cookieHeader);
  await post(body, false, member.cookieHeader);
  await db.user.update({
    where: { id: visitor.user.id },
    data: { emailVerifiedAt: null },
  });
  const invited = await open({
    audience: 'invited',
    inviteEmail: visitor.user.email,
  });
  const form = delivery(invited.endpoint);
  await post(form);
  await post(form, false, member.cookieHeader);
  await post(form, false, visitor.cookieHeader);
  await db.user.update({
    where: { id: visitor.user.id },
    data: { emailVerifiedAt: new Date() },
  });
  await post(form, true, visitor.cookieHeader);
  const [stored] = await db.$queryRaw<
    { data: string }[]
  >`SELECT row_to_json(s)::text AS data FROM extension_submission_endpoints s WHERE endpoint_id=${invited.endpoint}::uuid`;
  t.false(stored.data.includes(visitor.user.email));
  await db.$executeRaw`UPDATE extension_submission_endpoints SET window_count=60,window_at=clock_timestamp() WHERE endpoint_id=${invited.endpoint}::uuid`;
  await post(delivery(invited.endpoint), false, visitor.cookieHeader);
  await db.$executeRaw`UPDATE extension_submission_endpoints SET window_at=clock_timestamp()-interval '2 minutes' WHERE endpoint_id=${invited.endpoint}::uuid`;
  await post(delivery(invited.endpoint), true, visitor.cookieHeader);
  const before = await query(a);
  if (before.status !== 'page') throw new Error('Missing records');
  t.is(before.total, 3);
  await enroll(initial.policyVersion, {
    policy: {
      ...policy,
      roles: policy.roles.map(role => ({
        ...role,
        actions: role.actions.filter(action => action !== 'automate'),
      })),
    },
  });
  await post(form, false, visitor.cookieHeader);
  await post(delivery(signed.endpoint), false, visitor.cookieHeader);
  const after = await query(a);
  if (after.status !== 'page') throw new Error('Missing records');
  t.is(after.total, 3);
});

test('external submissions roll back a failure at the final check and worker expiry drops only configuration and receipts', async t => {
  const { a, open, post, delivery, query, changes, db } =
    await submissionFixture(t);
  const saved = await open();
  const endpoint = saved.endpoint;
  const body = delivery(endpoint);
  const authority = app.get(ExtensionAuthority);
  const check = authority.checkDeadline.bind(authority);
  let final = 0;
  const race = Sinon.stub(authority, 'checkDeadline').callsFake(until => {
    if (until === saved.expiresAt) {
      final++;
      throw new Error('Simulated expiration before commit');
    }
    check(until);
  });
  try {
    await post(body);
  } finally {
    race.restore();
  }
  t.is(final, 1);
  const pending = await query(a);
  if (pending.status !== 'page') throw new Error('Missing records');
  t.is(pending.total, 0);
  const log = await changes(a);
  if (log.status !== 'page') throw new Error('Missing history');
  t.is(log.events.length, 0);
  const receipts = () =>
    db.$queryRaw<
      unknown[]
    >`SELECT 1 FROM extension_submission_receipts WHERE endpoint_id=${endpoint}::uuid`;
  t.is((await receipts()).length, 0);
  await post(body, true);
  t.is((await receipts()).length, 1);
  const rows = await query(a);
  if (rows.status !== 'page') throw new Error('Missing submitted record');
  t.is(rows.total, 1);
  await db.$executeRaw`UPDATE extension_submission_endpoints SET created_at=clock_timestamp()-interval '2 days',expires_at=clock_timestamp()-interval '1 day' WHERE endpoint_id=${endpoint}::uuid`;
  await post(delivery(endpoint));
  await post(body);
  await app.get(ExtensionMaintenance).sweep();
  t.is((await receipts()).length, 0);
  t.is(
    (
      await db.$queryRaw<
        unknown[]
      >`SELECT 1 FROM extension_submission_endpoints WHERE endpoint_id=${endpoint}::uuid`
    ).length,
    0
  );
  t.deepEqual(await query(a), rows);
});

test('record connections retire only past-window revocations and recover exhausted slots', async t => {
  const { act, id, link, db, profile, write, request } =
    await connectionFixture(t);
  const approved = await act(link);
  const active = randomUUID(),
    candidate = randomUUID();
  await write([{ ...profile, id: candidate }]);
  await db.$executeRaw`INSERT INTO extension_record_connections
    (connection_id,workspace_id,extension_id,type_id,owner_id,revision,state,scope_info,profile_hash,consent)
    SELECT CASE WHEN n=1 THEN ${active}::uuid ELSE gen_random_uuid() END,workspace_id,
      extension_id,type_id,owner_id,gen_random_uuid(),'active',scope_info,profile_hash,consent
    FROM extension_record_connections CROSS JOIN generate_series(1,31) n
    WHERE connection_id=${id}::uuid`;
  const change = {
    action: 'connection-plan',
    step: { ...link, id: candidate },
  };
  const full = { status: 'error', code: 'limit' };
  t.deepEqual(await request(change), full);
  await act({ id, action: 'revoke', revision: approved.revision });
  await app.get(ExtensionMaintenance).sweep();
  t.deepEqual(await request(change), full);
  await db.$executeRaw`UPDATE extension_connection_audit
    SET occurred_at=now()-interval '91 days' WHERE connection_id=${id}::uuid`;
  await db.$executeRaw`UPDATE extension_record_connections
    SET updated_at=now()-interval '91 days' WHERE connection_id IN (${id}::uuid,${active}::uuid)`;
  // Bounded cleanup retires older audit entries before the revocation.
  await app.get(ExtensionMaintenance).sweep();
  await app.get(ExtensionMaintenance).sweep();
  t.is((await request(change)).status, 'review');
  const remaining = await db.$queryRaw<{ id: string }[]>`
    SELECT connection_id AS id FROM extension_record_connections WHERE connection_id IN (${id}::uuid,${active}::uuid)`;
  t.deepEqual(remaining, [{ id: active }]);
});

test('record connections revoke a live stream even if a reviewed cursor advanced while the dialog was open', async t => {
  const { act, id, link, plan, apply, post, state } =
    await connectionFixture(t);
  const { revision } = await act(link);
  const stop = { id, action: 'revoke', revision };
  const { review } = await plan(stop);
  t.is(
    (
      await post(revision, {
        sequence: 1,
        eventId: createRetryKey(),
        values: { code: 'in flight' },
      })
    ).status,
    200
  );
  const saved = await apply(stop, review);
  if (saved.status !== 'saved') throw new Error('Revocation not applied');
  t.is(saved.connection.state, 'revoked');
  t.is(saved.connection.next, 2);
  t.is(
    (
      await post(revision, {
        sequence: 2,
        eventId: createRetryKey(),
        values: { code: 'later' },
      })
    ).status,
    403
  );
  t.is((await state()).next, 2);
});

// A single conditional rule and delta are shared by all gateways. Only the
// transport envelope, the assigned record identity and the error disclosure
// differ. A corrected change through the same endpoint must succeed.
const missingEstimate = { phase: 'b' };
const withEstimate = { ...missingEstimate, estimate: 7 };
const requiredEstimate = [{ field: 'estimate', code: 'required' as const }];

async function expectOnlyRecordEvents(
  t: ExecutionContext,
  s: Pick<Awaited<ReturnType<typeof recordFixture>>, 'a' | 'changes'>,
  count: number
) {
  const page = await s.changes(s.a);
  if (page.status !== 'page') throw new Error('Missing audit page');
  t.is(page.events.length, count);
}

test('record rule parity across direct saves, import and bulk preflight, transactional batches and checkpoint writes', async t => {
  const s = await checkpointFixture(t, 'conditional');
  const { a, first, id, run, read, save, transaction, checkpoint, advance } = s;
  const values = { code: 'matrix', ...missingEstimate };
  const bad = { status: 'invalid' as const, issues: requiredEstimate };
  t.deepEqual(await run(a, save(id, values)), bad);
  // Archive imports and non-atomic bulk writes call this proposal check
  // before review, followed by the same save operation as direct writes.
  t.deepEqual(
    await run(a, {
      action: 'get',
      id,
      writable: {
        operation: 'create',
        fields: Object.keys(values),
        proposal: { values },
      },
    }),
    bad
  );
  const batch = {
    retryKey: createRetryKey(),
    operations: [
      {
        type: 'entry',
        version: 1,
        id: randomUUID(),
        values: { code: 'must-roll-back', phase: 'a' },
      },
      { type: 'entry', version: 1, id, values },
    ],
  };
  t.deepEqual(await transaction(a, { action: 'plan', transaction: batch }), {
    status: 'rejected',
    index: 1,
    code: 'invalid',
    issues: requiredEstimate,
  });
  const point = await checkpoint();
  const binding = { ...first.binding, values };
  t.deepEqual(
    await read({ action: 'sync-plan', step: { ...first, binding } }),
    bad
  );
  t.deepEqual(await checkpoint(), point);
  await expectOnlyRecordEvents(t, s, 0);
  const empty = await s.query(a);
  if (empty.status !== 'page') throw new Error('Expected query');
  t.is(empty.total, 0);
  await advance({
    ...first,
    binding: { ...binding, values: { ...values, ...withEstimate } },
  });
  await expectOnlyRecordEvents(t, s, 1);
});

test('record rule parity for approvals rejects the missing estimate before collecting any votes', async t => {
  const s = await approvalFixture(t, 'conditional');
  const edit = (values: object) => ({
    ...s.submit,
    draft: {
      ...s.submit.draft,
      updates: [
        {
          id: s.row.id,
          version: s.row.version,
          values,
        },
      ],
    },
  });
  t.deepEqual(
    await s.ask(s.a, {
      action: 'approval-plan',
      change: edit(missingEstimate),
    }),
    {
      status: 'error',
      code: 'invalid',
    }
  );
  await expectOnlyRecordEvents(t, s, 1);
  const accepted = await s.act(s.a, edit(withEstimate));
  t.is(accepted.state, 'pending');
  await expectOnlyRecordEvents(t, s, 1);
});

test('record rule parity for jobs rejects the schedule and also a lookup that changes between review and execution', async t => {
  const s = await jobFixture(t, 'conditional');
  const draft = s.schedule([
    { kind: 'create', values: { code: 'matrix', ...missingEstimate } },
  ]);
  t.deepEqual(await s.reviewJob(draft), { status: 'error', code: 'invalid' });
  await expectOnlyRecordEvents(t, s, 0);
  const source = randomUUID();
  const saved = await s.run(
    s.a,
    s.save(source, { code: 'source', phase: 'a' })
  );
  if (saved.status !== 'ok') throw new Error('Missing source');
  const planned = await s.runChange(
    s.schedule([
      { kind: 'lookup', id: source, fields: ['phase'] },
      {
        kind: 'create',
        values: { code: 'matrix' },
        map: [{ from: 0, field: 'phase', into: 'phase' }],
      },
    ])
  );
  t.is(
    (await s.run(s.other, s.save(source, withEstimate, saved.record.version)))
      .status,
    'ok'
  );
  await s.worker().drain();
  const [failed] = (await s.runs(planned.id)).items;
  t.is(failed.state, 'failed');
  t.is(failed.reason, 'invalid');
  await expectOnlyRecordEvents(t, s, 2);
  const retry = await s.runChange(
    s.schedule([
      { kind: 'create', values: { code: 'matrix', ...withEstimate } },
    ])
  );
  await s.worker().drain();
  t.is((await s.runs(retry.id)).items[0].state, 'completed');
  await expectOnlyRecordEvents(t, s, 3);
});

test('record rule parity for a signed incoming event preserves the cursor and admits the corrected delivery', async t => {
  const s = await connectionFixture(t, 'conditional');
  const { revision } = await s.act(s.link);
  const event = {
    eventId: createRetryKey(),
    sequence: 1,
    values: { code: 'matrix', ...missingEstimate },
  };
  const rejected = await s.post(revision, event);
  t.is(rejected.status, 422);
  t.deepEqual(rejected.body, { status: 'invalid' });
  t.is((await s.state()).next, 1);
  await expectOnlyRecordEvents(t, s, 0);
  const corrected = await s.post(revision, {
    ...event,
    values: { ...event.values, ...withEstimate },
  });
  t.is(corrected.status, 200);
  t.deepEqual(corrected.body, { status: 'accepted', next: 2 });
  await expectOnlyRecordEvents(t, s, 1);
});

test('record rule parity for a write-only submission rejects the same missing estimate without disclosing the field', async t => {
  const s = await submissionFixture(t, 'conditional');
  const item = await s.open();
  const body = s.delivery(item.endpoint);
  await s.post({ ...body, fields: missingEstimate });
  await expectOnlyRecordEvents(t, s, 0);
  await s.post({ ...body, fields: withEstimate }, true);
  await expectOnlyRecordEvents(t, s, 1);
});

test('record rule parity on draft replay checks the current related row on both fresh review and held approval', async t => {
  const s = await checkpointFixture(t, 'conditional');
  const { a, other, run, save, transaction } = s;
  const id = randomUUID();
  const saved = await run(a, save(id, { phase: 'a', code: 'source' }));
  if (saved.status !== 'ok') throw new Error('Missing source');
  const draft = {
    type: 'entry',
    version: 1,
    id: randomUUID(),
    values: { phase: 'a', code: 'pending', related: id },
  };
  const queued = { retryKey: createRetryKey(), operations: [draft] };
  const plan = { action: 'plan', transaction: queued };
  const before = await transaction(a, plan);
  if (before.status !== 'review') throw new Error('Valid when queued');
  t.is(
    (await run(other, save(id, withEstimate, saved.record.version))).status,
    'ok'
  );
  const issues = [{ field: 'related', code: 'condition' as const }];
  const rejected = {
    status: 'rejected' as const,
    index: 0,
    code: 'invalid' as const,
    issues,
  };
  // Draft.submit sends the retained retry key through this atomic gateway.
  t.deepEqual(await transaction(other, plan), rejected);
  t.deepEqual(
    await transaction(
      a,
      { action: 'commit', transaction: queued },
      before.review
    ),
    rejected
  );
  t.deepEqual(await run(a, save(draft.id, draft.values)), {
    status: 'invalid',
    issues,
  });
  await expectOnlyRecordEvents(t, s, 2);
  t.is(
    (await run(a, save(draft.id, { phase: 'a', code: 'pending' }))).status,
    'ok'
  );
});

test('record rule parity also revalidates an unchanged value after a related record changes', async t => {
  const s = await checkpointFixture(t, 'conditional');
  const { a, other, run, save } = s;
  const parent = randomUUID(),
    child = randomUUID();
  const target = await run(a, save(parent, { phase: 'a', code: 'source' }));
  const row = await run(
    a,
    save(child, { phase: 'a', code: 'child', related: parent })
  );
  if (target.status !== 'ok' || row.status !== 'ok')
    throw new Error('Missing relationship');
  t.is(
    (await run(other, save(parent, withEstimate, target.record.version)))
      .status,
    'ok'
  );
  t.deepEqual(await run(a, save(child, { phase: 'a' }, row.record.version)), {
    status: 'invalid',
    issues: [{ field: 'related', code: 'condition' }],
  });
  await expectOnlyRecordEvents(t, s, 3);
});

if (splitRecovery) {
  test('split worker recovery across a real crash, lease expiry, duplicate delivery and prior revocation', async t => {
    t.timeout(180_000);
    const { assertWorkerRecovery } = await import('./job-recovery');
    t.false(globalThis.env.isWorker);
    const s = await jobFixture(t);
    const steps = (code: string) => [
      { kind: 'create', values: { code } },
      { kind: 'notify', from: 0 },
    ];
    const revoked = await s.runChange(s.schedule(steps('must-not-run')));
    const replacement = await s.enroll(s.enrollment.policyVersion, {
      policy: s.policy,
    });
    t.not(replacement.policyVersion, s.enrollment.policyVersion);
    const active = await s.runChange(s.schedule(steps('recovered-once')));
    for (const client of [s.a, s.b, s.c, s.other]) {
      client.disconnect();
      t.false(client.connected);
    }
    await assertWorkerRecovery(t, s.db, s.workspaceId, active.id, revoked.id);
  });
}

export async function deliveryFixture(t: ExecutionContext, scoped = false) {
  const s = await connectionFixture(t, false, scoped);
  const { a, b, db } = s;
  const account = (client: SocketIOClient) =>
    client === b ? s.member.user.id : s.owner.user.id;
  const tickets = app.get(RecordTickets);
  const channels = app.get(RecordChannels);
  const transport = Sinon.stub(app.get(ConnectionTransport), 'post').resolves(
    true
  );
  const signal = Sinon.spy(channels, 'changed');
  const email = Sinon.stub(channels, 'email').resolves('queued');
  t.teardown(() => {
    transport.restore();
    signal.restore();
    email.restore();
  });
  const worker = () =>
    new ExtensionDeliveryWorker(
      db,
      app.get(ExtensionAuthority),
      app.get(ExtensionRecords),
      app.get(RecordConnections),
      channels
    );
  const request = async (
    client: SocketIOClient,
    task: object,
    review?: object
  ) => {
    const identity = {
      ...s.scope,
      type: s.schema.type,
      version: s.schema.version,
      accountId: account(client),
      authority: await s.lease(client),
    };
    return review
      ? unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.delivery.apply', {
            ...identity,
            task,
            review,
          })
        ).result
      : unwrapResponse(
          t,
          await realtimeRequest(client, 'workspace.records.delivery', {
            ...identity,
            task,
          })
        ).result;
  };
  const review = (change: object, client = a) =>
    request(client, { action: 'delivery-plan', change });
  const publish = (change: object, ticket: object, client = a) =>
    request(client, { action: 'delivery-apply', change }, ticket);
  const saveRoute = async (change: object, client = a) => {
    const plan = await review(change, client);
    if (plan.status !== 'review')
      throw new Error('Review refused: ' + JSON.stringify(plan));
    const stored = await publish(change, plan.review, client);
    if (stored.status !== 'saved')
      throw new Error('Route refused: ' + JSON.stringify(stored));
    return stored.route;
  };
  const follow = (settings: object = {}) => ({
    action: 'follow',
    id: randomUUID(),
    channels: ['inbox'],
    actions: ['create', 'update', 'scheduled'],
    ...settings,
  });
  const outgoing = (settings: object = {}) => ({
    action: 'send',
    id: randomUUID(),
    actions: ['create', 'update', 'delete'],
    fields: ['estimate'],
    connection: s.id,
    ...settings,
  });
  const log = async (
    kind: 'send' | 'follow',
    client = a,
    options: object = {}
  ) => {
    const result = await request(client, {
      action: 'delivery-log',
      kind,
      first: 12,
      ...options,
    });
    if (result.status !== 'log')
      throw new Error('Delivery log unavailable: ' + JSON.stringify(result));
    return result;
  };
  const writeRecord = async (
    values: Record<string, string | number> = {},
    id = randomUUID()
  ) => {
    const inserted = await s.run(
      a,
      s.save(id, { code: id, estimate: 11, private: 'classified', ...values })
    );
    if (inserted.status !== 'ok')
      throw new Error('Refused test write: ' + JSON.stringify(inserted));
    return inserted.record;
  };
  const inbox = async (client: SocketIOClient, options: object = {}) => {
    const result = unwrapResponse(
      t,
      await realtimeRequest(client, 'notification.records', {
        action: 'list',
        accountId: account(client),
        ...options,
      })
    );
    if (result.action !== 'list') throw new Error('Missing inbox');
    return result;
  };
  const actOn = async (
    client: SocketIOClient,
    action: 'open' | 'mark',
    id: string,
    read?: boolean
  ) =>
    unwrapResponse(
      t,
      await realtimeRequest(client, 'notification.records', {
        action,
        id,
        accountId: account(client),
        ...(read !== undefined ? { read } : {}),
      })
    );
  return {
    ...s,
    pushDevices: () => app.get(RecordPushDevices),
    pushTransport: () => app.get(RecordPushTransport),
    pushRequest: () => app.POST('/api/extension-push/device'),
    reviewRoute: review,
    publish,
    requestRoute: request,
    saveRoute,
    account,
    tickets,
    signal,
    email,
    transport,
    worker,
    follow,
    outgoing,
    log,
    writeRecord,
    inbox,
    actOn,
  };
}
test('record delivery keeps changes private until opt-in, filters fields and synchronizes unread state across clients', async t => {
  const s = await deliveryFixture(t);
  const { a, b, other, db, worker, tickets, signal } = s;
  await s.writeRecord();
  const mine = s.follow({ channels: ['inbox', 'desktop', 'mobile', 'email'] });
  const proposal = await s.reviewRoute(mine);
  if (proposal.status !== 'review') throw new Error('Missing follow review');
  t.is(
    (await s.publish({ ...mine, channels: ['inbox'] }, proposal.review)).status,
    'error'
  );
  const active = await s.saveRoute(mine);
  await s.saveRoute(s.follow(), b);
  const live = await s.writeRecord();
  t.is((await s.inbox(a)).unread, 0);
  await Promise.all([worker().drain(), worker().drain()]);
  const owner = await s.inbox(a);
  const reader = await s.inbox(b);
  t.is(owner.unread, 1);
  t.is(reader.unread, 1);
  t.is(signal.callCount, 2);
  t.is(s.email.callCount, 1);
  t.deepEqual(Object.keys(reader.items[0]).sort(), ['at', 'id', 'read']);
  const ticket = reader.items[0].id;
  const details = await s.actOn(b, 'open', ticket);
  if (details.action !== 'open' || !details.record)
    throw new Error('Missing record detail');
  t.is(details.record.id, live.id);
  t.is(details.record.values?.estimate, 11);
  t.false(Object.hasOwn(details.record.values ?? {}, 'private'));
  t.is(await tickets.open(s.account(a), ticket), null);
  t.false(await tickets.mark(s.account(a), ticket, true));
  const own = owner.items[0].id;
  await s.actOn(other, 'mark', own, true);
  t.is((await s.inbox(a)).unread, 0);
  await s.actOn(a, 'mark', own, false);
  t.is((await s.inbox(other)).unread, 1);
  const id = s.account(a);
  t.deepEqual(
    (
      await Promise.all([
        tickets.claimAlert(id, 'desktop'),
        tickets.claimAlert(id, 'desktop'),
      ])
    ).sort((a, b) => Number(a) - Number(b)),
    [false, true]
  );
  t.true(await tickets.claimAlert(id, 'mobile'));
  t.false(await tickets.claimAlert(id, 'mobile'));
  t.false(await tickets.claimAlert(s.account(b), 'mobile'));
  // Simulate a lost delivery acknowledgement and a native email callback.
  await tickets.emailResult(own, 'sent');
  await tickets.emailResult(own, 'failed');
  await db.$executeRaw`INSERT INTO extension_change_outbox(event_id) SELECT event_id FROM extension_record_notices WHERE id=${own}::uuid`;
  await worker().drain();
  t.is((await s.inbox(a)).unread, 1);
  t.is(signal.callCount, 4);
  t.is(s.email.callCount, 1);
  // Replaying the same outbox entry must not bill either recipient again.
  const [usage] = await db.$queryRaw<
    { used: number }[]
  >`SELECT sum(used)::int AS used
    FROM extension_delivery_days WHERE workspace_id=${s.workspaceId}`;
  t.is(usage.used, 2);
  const log = await s.log('follow');
  t.deepEqual(log.items.map(i => i.channel).sort(), [
    'desktop',
    'email',
    'inbox',
    'mobile',
  ]);
  t.true(log.items.every(i => i.state === 'sent'));
  t.false(JSON.stringify(log).includes('classified'));
  // A change visible only to the owner cannot increment another inbox.
  t.is(
    (await s.run(a, s.save(live.id, { private: 'changed' }, live.version)))
      .status,
    'ok'
  );
  await worker().drain();
  t.is((await s.inbox(b)).unread, 1);
  t.is((await s.inbox(a)).unread, 2);
  const muted = await s.saveRoute({
    action: 'mute',
    kind: 'follow',
    id: active.id,
    revision: active.revision,
  });
  t.is(muted.state, 'muted');
  t.is(await tickets.open(id, own), null);
  await s.writeRecord();
  await worker().drain();
  t.is((await s.inbox(a)).unread, 0);
  t.is((await s.inbox(b)).unread, 2);
});

test('record delivery limits managed events to the reviewed fields and stops a queued request after revocation', async t => {
  const s = await deliveryFixture(t);
  const { a, b, id, link, act, transport, db, worker } = s;
  const { revision } = await act(link);
  const route = s.outgoing();
  t.is((await s.reviewRoute(route, b)).status, 'error');
  t.is(
    (await s.reviewRoute({ ...route, fields: ['private'] })).status,
    'error'
  );
  const plan = await s.reviewRoute(route);
  if (plan.status !== 'review') throw new Error('No destination review');
  t.is(plan.destination?.origin, 'https://records.qa.invalid');
  t.false(JSON.stringify(plan).includes('private-route'));
  t.is((await s.publish(route, plan.review)).status, 'saved');
  t.is((await s.publish(route, plan.review)).status, 'error');
  const first = await s.writeRecord();
  await worker().drain();
  t.is(transport.callCount, 1);
  const sent = JSON.parse(transport.firstCall.args[2]);
  t.is(sent.id, first.id);
  t.is(sent.action, 'create');
  t.deepEqual(sent.values, { estimate: 11 });
  const updated = await s.run(
    a,
    s.save(first.id, { private: 'unseen' }, first.version)
  );
  if (updated.status !== 'ok') throw new Error('Missing update');
  await worker().drain();
  t.is(transport.callCount, 1);
  t.is(
    (await s.run(a, s.save(first.id, { estimate: 15 }, updated.record.version)))
      .status,
    'ok'
  );
  await expandDeliveries(db, 'changes');
  const claim = await claimDelivery(db);
  if (!claim) throw new Error('Expected request claim');
  await act({ id, revision, action: 'revoke' });
  await worker().execute(claim);
  t.is(transport.callCount, 1);
  const log = await s.log('send');
  t.deepEqual(
    log.items.map(item => item.state),
    ['revoked', 'skipped', 'sent']
  );
  t.false(JSON.stringify(log).includes('private-route'));
  t.false(JSON.stringify(log).includes('classified'));
  t.is(
    (
      await s.requestRoute(b, {
        action: 'delivery-log',
        kind: 'send',
        first: 1,
      })
    ).status,
    'error'
  );
});

test('record delivery reconciles only matching native receipts after a worker loses the acknowledgement', async t => {
  const s = await deliveryFixture(t);
  const { a, b, db, tickets, workspaceId } = s;
  const recipient = s.account(a);
  const { email } = await db.user.update({
    where: { id: recipient },
    data: { registered: true, emailVerifiedAt: new Date() },
    select: { email: true },
  });
  await s.saveRoute(s.follow({ channels: ['inbox', 'email'] }));
  for (let n = 0; n < 3; n++) await s.writeRecord();
  await s.worker().drain();
  const result = await s.inbox(a);
  t.is(result.unread, 3);
  const [delivered, revoked, failed] = result.items.map(item => item.id);
  t.true(await tickets.mayEmail(recipient, delivered, email));
  t.false(await tickets.mayEmail(s.account(b), delivered, email));
  t.false(
    await tickets.mayEmail(recipient, delivered, 'someone@example.invalid')
  );
  await s.actOn(a, 'mark', revoked, true);
  t.false(await tickets.mayEmail(recipient, revoked, email));
  // These are already anonymized terminal ledger entries. No provider
  // is contacted and no live mail job or worker callback is needed.
  const store = (
    ticket: string,
    status: string,
    lastErrorCode: string | null = null
  ) =>
    db.mailDelivery.create({
      data: {
        mailName: 'RecordActivity',
        mailClass: 'collaboration_notice',
        dedupeKey: 'record-activity:' + ticket,
        notificationId: ticket,
        actorUserId: recipient,
        workspaceId,
        recipientUserId: recipient,
        recipientHash: 'synthetic',
        recipientDomain: 'example.invalid',
        retentionState: 'anonymized',
        status,
        lastErrorCode,
        settledAt: new Date(),
        anonymizedAt: new Date(),
      },
    });
  const first = await store(delivered, 'sent');
  await db.mailDelivery.update({
    where: { id: first.id },
    data: { dedupeKey: 'unrelated:' + delivered },
  });
  t.is(await reconcileRecordMail(db, tickets), 0);
  await db.mailDelivery.update({
    where: { id: first.id },
    data: {
      dedupeKey: 'record-activity:' + delivered,
      recipientUserId: s.account(b),
    },
  });
  t.is(await reconcileRecordMail(db, tickets), 0);
  await db.mailDelivery.update({
    where: { id: first.id },
    data: { recipientUserId: recipient },
  });
  await store(revoked, 'skipped', 'record_access_changed');
  await store(failed, 'canceled', 'quota_commit_failed');
  await Promise.all([
    reconcileRecordMail(db, tickets),
    reconcileRecordMail(db, tickets),
  ]);
  t.is(await reconcileRecordMail(db, tickets), 0);
  const log = (await s.log('follow')).items.filter(
    row => row.channel === 'email'
  );
  t.deepEqual(log.map(item => item.state).sort(), [
    'failed',
    'revoked',
    'sent',
  ]);
  for (const row of log)
    t.is(row.history.filter(item => item.state === row.state).length, 1);
  t.false(await tickets.mayEmail(recipient, delivered, email));
  t.is(s.email.callCount, 3);
});

test('record delivery keeps settled mail eligible across multiple recovery sweeps after a long outage', async t => {
  t.timeout(90_000);
  const s = await deliveryFixture(t);
  const { a, db, tickets, workspaceId } = s;
  const recipient = s.account(a);
  await s.saveRoute(s.follow({ channels: ['inbox', 'email'] }));
  for (let n = 0; n < 35; n++) await s.writeRecord();
  const worker = s.worker();
  for (let n = 0; n < 4; n++) if ((await worker.drain()) === 0) break;
  t.is(s.email.callCount, 35);
  const first = await tickets.list(recipient, { first: 32 });
  if (!first.next) throw new Error('Expected two native inbox pages');
  const second = await tickets.list(recipient, { after: first.next });
  const entries = [...first.items, ...second.items];
  t.is(new Set(entries.map(row => row.id)).size, 35);
  // One queued email has no provider outcome. All others were accepted
  // before worker downtime, outside today's one-day delivery window.
  await db.mailDelivery.createMany({
    data: entries.slice(1).map(({ id }) => ({
      mailName: 'RecordActivity',
      mailClass: 'collaboration_notice',
      dedupeKey: 'record-activity:' + id,
      notificationId: id,
      actorUserId: recipient,
      workspaceId,
      recipientUserId: recipient,
      recipientHash: 'synthetic',
      recipientDomain: 'example.invalid',
      retentionState: 'anonymized',
      status: 'sent',
      settledAt: new Date(),
      anonymizedAt: new Date(),
    })),
  });
  await db.$executeRaw`UPDATE extension_record_deliveries SET created_at=now()-interval '2 days'
    WHERE workspace_id=${workspaceId} AND channel='email'`;
  // The last accepted message was enqueued but the extension worker died
  // before marking the attempt queued. Neither an expired lease claim nor
  // the first maintenance pass may overwrite the terminal native receipt.
  const interrupted = entries[entries.length - 1].id;
  t.is(
    await db.$executeRaw`UPDATE extension_record_deliveries d
    SET state='running',lease_id=gen_random_uuid(),ended_at=NULL,
        available_at=now()-interval '25 hours',created_at=now()-interval '26 hours'
    FROM extension_record_notices n WHERE n.id=${interrupted}::uuid
      AND n.event_id=d.event_id AND n.recipient_id=d.target_id AND d.channel='email'`,
    1
  );
  t.is(await claimDelivery(db), undefined);
  const counts = () => db.$queryRaw<
    { sent: number; queued: number; running: number; expired: number }[]
  >`
    SELECT count(*) FILTER(WHERE state='sent')::int AS sent,
      count(*) FILTER(WHERE state='running')::int AS running,
      count(*) FILTER(WHERE state='queued')::int AS queued,
      count(*) FILTER(WHERE state='expired')::int AS expired
    FROM extension_record_deliveries WHERE workspace_id=${workspaceId} AND channel='email'`;
  const maintenance = new ExtensionMaintenance(db, tickets);
  await maintenance.sweep();
  t.deepEqual(await counts(), [
    { sent: 32, queued: 1, running: 1, expired: 1 },
  ]);
  t.is(await claimDelivery(db), undefined);
  await maintenance.sweep();
  t.deepEqual(await counts(), [
    { sent: 34, queued: 0, running: 0, expired: 1 },
  ]);
  t.is(s.email.callCount, 35);
});

test('record revocation while subscribed blocks a retained draft, pending export, claimed job, history and restricted aggregates', t =>
  exerciseRevocation(t, false));
test('record scopes X02 revoking membership invalidates the open subscription, draft, pending export, claimed job and aggregates', t =>
  exerciseRevocation(t, true));
async function exerciseRevocation(t: ExecutionContext, scoped: boolean) {
  const s = await jobFixture(t, false, scoped);
  const available = { key: 'shared', bindings: s.policy.bindings };
  const policy = scoped
    ? await s.enroll(s.enrollment.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [available, { key: 'group', bindings: s.policy.bindings }],
        },
      })
    : s.enrollment;
  const {
    a,
    other,
    scope,
    workspaceId,
    run,
    query,
    changes,
    save,
    transaction,
  } = s;
  const secret = randomUUID();
  const sensitive = await run(
    other,
    save(secret, {
      code: 'project-hidden',
      phase: 'b',
      estimate: 100,
      ...(scoped && { zone: 'group' }),
    })
  );
  const visible = await run(
    other,
    save(randomUUID(), {
      code: 'project-visible',
      phase: 'a',
      estimate: 4,
      ...(scoped && { zone: 'shared' }),
    })
  );
  if (sensitive.status !== 'ok' || visible.status !== 'ok')
    throw new Error('Missing fixture records');
  const expected = sensitive.record.version;
  const topic = 'workspace.records.policy.changed';
  unwrapResponse(
    t,
    await emitWithAck(other, 'realtime:subscribe', {
      topic,
      input: { workspaceId },
      clientVersion: '0.27.5',
    })
  );
  const tail = await changes(other, { tail: true });
  if (tail.status !== 'page') throw new Error('Missing history cursor');
  const approved = await query(other, {}, 'export');
  if (approved.status !== 'page')
    throw new Error('Expected initial complete export');
  t.is(approved.total, 2);

  const draft = {
    retryKey: createRetryKey(),
    operations: [
      {
        type: 'entry',
        version: 1,
        id: secret,
        expected,
        values: { estimate: 201 },
      },
    ],
  };
  const preview = await transaction(other, {
    action: 'plan',
    transaction: draft,
  });
  if (preview.status !== 'review')
    throw new Error('Expected an authorized draft');
  const schedule = await s.runChange(
    s.schedule([
      {
        kind: 'update',
        id: secret,
        version: expected,
        values: { estimate: 202 },
      },
    ])
  );
  t.true(await scheduleDue(s.db));
  const job = await s.claim();
  t.is(job.schedule, schedule.id);
  const pendingExport = await s.lease(other);
  const changed = waitForEvent<{ topic: string; event: unknown }>(
    other,
    'realtime:event',
    event => event.topic === topic
  );
  await s.enroll(policy.policyVersion, {
    policy: {
      ...s.policy,
      ...(scoped
        ? { scopes: [available, { key: 'group', bindings: [] }] }
        : { restrictions: [{ type: 'entry', record: secret, roles: [] }] }),
    },
  });
  t.deepEqual((await changed).event, {
    changed: true,
    reason: 'record-policy-updated',
  });
  const denied = { status: 'error', code: 'permission_denied' } as const;
  const held = unwrapResponse(
    t,
    await realtimeRequest(other, 'workspace.records.query', {
      ...scope,
      type: 'entry',
      version: 1,
      authority: pendingExport,
      task: { action: 'export', spec: { snapshot: approved.snapshot } },
    })
  );
  t.deepEqual(held.result, denied);
  t.deepEqual(await query(other, {}, 'export'), denied);
  t.deepEqual(await run(other, { action: 'get', id: secret }), denied);
  t.deepEqual(
    await run(other, save(secret, { estimate: 203 }, expected)),
    denied
  );
  t.deepEqual(
    await transaction(
      other,
      { action: 'commit', transaction: draft },
      preview.review
    ),
    { status: 'error', code: 'stale' }
  );
  // A denied transaction deliberately omits the failing operation index.
  t.deepEqual(
    await transaction(other, { action: 'plan', transaction: draft }),
    denied
  );
  await s.worker().execute(job);
  t.deepEqual(
    await s.db
      .$queryRaw`SELECT state,operation_id FROM extension_jobs WHERE id=${job.job}::uuid`,
    [{ state: 'revoked', operation_id: null }]
  );
  t.deepEqual(
    await s.db
      .$queryRaw`SELECT revision,fields->>'estimate' AS value FROM extension_records
    WHERE workspace_id=${workspaceId} AND record_id=${secret}::uuid`,
    [{ revision: expected, value: '100' }]
  );
  t.deepEqual(
    await s.db.$queryRaw`SELECT 1 FROM extension_record_receipts
    WHERE retry_key IN (${draft.retryKey}::uuid,${job.job}::uuid)`,
    []
  );

  t.deepEqual(await changes(other, { after: tail.cursor }), { status: 'gap' });
  t.deepEqual(await changes(other, { id: secret }), denied);
  // A fresh history subscription still sees only authorized data.
  const history = await changes(other);
  if (history.status !== 'page') throw new Error('Missing current history');
  t.deepEqual(
    history.events.map(event => event.id),
    [visible.record.id]
  );
  const publicValues = await query(other, {
    search: { fields: ['code'], text: 'project-' },
    groupBy: 'phase',
    measure: 'estimate',
  });
  if (publicValues.status !== 'page')
    throw new Error('Missing restricted query');
  t.deepEqual(
    publicValues.items.map(row => row.id),
    [visible.record.id]
  );
  t.is(publicValues.total, 1);
  const measures = { present: 1, missing: 0, sum: 4, average: 4 };
  t.deepEqual(publicValues.measures, measures);
  t.deepEqual(publicValues.groups, [{ key: 'a', count: 1, measures }]);
  const hidden = await query(other, {
    search: { fields: ['code'], text: 'hidden' },
    groupBy: 'phase',
    measure: 'estimate',
  });
  if (hidden.status !== 'page') throw new Error('Missing filtered result');
  t.is(hidden.total, 0);
  t.deepEqual(hidden.items, []);
  t.deepEqual(hidden.groups, []);
  const readback = JSON.stringify([publicValues, history, hidden]);
  t.false(readback.includes(secret));
  t.false(readback.includes('project-hidden'));
  t.is((await run(a, { action: 'get', id: visible.record.id })).status, 'ok');
}

test('record delivery keeps approved channels outside rollback and deduplicates a dropped atomic reply', async t => {
  const s = await deliveryFixture(t);
  const { a, b, db, transaction, transport, worker } = s;
  await s.act(s.link);
  await s.saveRoute(s.outgoing());
  await s.saveRoute(s.follow(), b);
  const plan = {
    retryKey: createRetryKey(),
    operations: [
      {
        type: 'entry',
        version: 1,
        id: randomUUID(),
        values: { code: 'first', estimate: 4 },
      },
      {
        type: 'entry',
        version: 1,
        id: randomUUID(),
        values: { code: 'first', estimate: 5 },
      },
    ],
  };
  const preview = () => transaction(a, { action: 'plan', transaction: plan });
  const commit = (review: object) =>
    transaction(a, { action: 'commit', transaction: plan }, review);
  t.is((await preview()).status, 'rejected');
  const none = async () => {
    await worker().drain();
    t.is(transport.callCount, 0);
    t.is((await s.inbox(b)).unread, 0);
    t.deepEqual(
      await db.$queryRaw`SELECT 1 FROM extension_record_deliveries WHERE workspace_id=${s.workspaceId}`,
      []
    );
  };
  await none();
  plan.operations[1].values.code = 'second';
  const approved = await preview();
  if (approved.status !== 'review')
    throw new Error('Review refused: ' + approved.status);
  await none();
  const result = await commit(approved.review);
  t.is(result.status, 'committed');
  t.is(transport.callCount, 0);
  t.is((await s.inbox(b)).unread, 0);
  await Promise.all([worker().drain(), worker().drain()]);
  t.is(transport.callCount, 2);
  t.is((await s.inbox(b)).unread, 2);
  const receipt = await transaction(a, {
    action: 'receipt',
    retryKey: plan.retryKey,
  });
  t.deepEqual(receipt, result);
  await worker().drain();
  t.is(transport.callCount, 2);
  t.is((await s.inbox(b)).unread, 2);
  const first = await s.log('send', a, { first: 1 });
  t.truthy(first.next);
  const next = await s.log('send', a, { first: 1, after: first.next });
  t.not(first.items[0].event, next.items[0].event);
  t.is(next.next, undefined);
});

test('record delivery reclaims lost workers, retries with the same event, audits bounded attempts and suspends the failing destination', async t => {
  const s = await deliveryFixture(t);
  const { db, a, transport, worker } = s;
  await s.act(s.link);
  await s.saveRoute(s.outgoing());
  const record = await s.writeRecord();
  transport.resolves(false);
  await expandDeliveries(db, 'changes');
  const claim = await claimDelivery(db);
  if (!claim) throw new Error('Missing delivery');
  const awaken = async () =>
    db.$executeRaw`UPDATE extension_record_deliveries SET available_at=now()-interval '1 second' WHERE id=${claim.id}::uuid`;
  await awaken();
  const replacement = await claimDelivery(db);
  if (!replacement) throw new Error('Missing replacement claim');
  await worker().execute(claim);
  t.is(transport.callCount, 0);
  await Promise.all([
    worker().execute(replacement),
    worker().execute(replacement),
  ]);
  t.is(transport.callCount, 1);
  let item = (await s.log('send')).items[0];
  t.is(item.attempts, 2);
  t.is(item.state, 'pending');
  t.true(item.history.some(entry => entry.reason === 'abandoned'));
  t.true(item.history.some(entry => entry.reason === 'delivery_failed'));
  t.true((item.nextAt ?? 0) > Date.now());
  for (let attempt = 3; attempt <= 5; attempt++) {
    await awaken();
    await worker().drain();
  }
  item = (await s.log('send')).items[0];
  t.is(item.state, 'failed');
  t.is(item.attempts, 5);
  t.is((await s.state()).state, 'suspended');
  t.is(transport.callCount, 4);
  for (const call of transport.getCalls()) {
    const data = JSON.parse(call.args[2]);
    t.is(data.eventId, item.event);
    t.is(data.id, record.id);
    t.deepEqual(data.values, { estimate: 11 });
  }
  await s.writeRecord();
  await worker().drain();
  t.is(transport.callCount, 4);
  t.is((await s.log('send', a)).items[0].state, 'revoked');
});

test('record delivery revision changes, unsubscribe, workspace revocation and expiry invalidate tickets and queued channels', async t => {
  const s = await deliveryFixture(t);
  const { a, b, db, tickets, worker, signal } = s;
  const account = s.account(b);
  const route = await s.saveRoute(
    s.follow({ channels: ['inbox', 'mobile'] }),
    b
  );
  const one = await s.writeRecord(),
    two = await s.writeRecord();
  await worker().drain();
  const prior = await s.inbox(b);
  t.is(prior.unread, 2);
  // Caller-facing timestamps are milliseconds. Distinct microseconds must
  // not skip the next ticket when they round to the same millisecond.
  await db.$executeRaw`UPDATE extension_record_notices SET issued_at=date_trunc('second',now())-interval '1 second'+
   CASE WHEN id=${prior.items[0].id}::uuid THEN interval '123900 microseconds' ELSE interval '123400 microseconds' END
   WHERE recipient_id=${account}`;
  const first = await s.inbox(b, { first: 1 });
  const second = await s.inbox(b, { first: 1, after: first.next });
  t.is(first.items.length, 1);
  t.is(second.items.length, 1);
  t.not(first.items[0].id, second.items[0].id);
  t.is(first.items[0].at, second.items[0].at);
  const ref = { id: route.id, revision: route.revision };
  const review = await s.reviewRoute(
    { action: 'remove', kind: 'follow', ...ref },
    b
  );
  if (review.status !== 'review')
    throw new Error('Missing subscription review');
  const changed = await s.saveRoute(
    s.follow({ ...ref, record: one.id, channels: ['inbox', 'desktop'] }),
    b
  );
  t.is(signal.callCount, 3);
  t.is(
    (
      await s.publish(
        { action: 'remove', kind: 'follow', ...ref },
        review.review,
        b
      )
    ).status,
    'error'
  );
  t.is((await s.inbox(b)).unread, 0);
  t.false(await tickets.claimAlert(account, 'mobile'));
  t.is(
    (await s.run(a, s.save(two.id, { estimate: 55 }, two.version))).status,
    'ok'
  );
  t.is(
    (await s.run(a, s.save(one.id, { estimate: 44 }, one.version))).status,
    'ok'
  );
  await worker().drain();
  const next = await s.inbox(b);
  t.is(next.unread, 1);
  t.is((await tickets.open(account, next.items[0].id))?.id, one.id);
  const remove = {
    action: 'remove',
    kind: 'follow',
    id: changed.id,
    revision: changed.revision,
  };
  const request = await s.reviewRoute(remove, b);
  if (request.status !== 'review') throw new Error('No unsubscribe ticket');
  t.is((await s.publish(remove, request.review, b)).status, 'removed');
  t.is((await s.inbox(b)).unread, 0);
  t.false(await tickets.claimAlert(account, 'desktop'));
  await s.saveRoute(s.follow({ channels: ['inbox', 'desktop'] }), b);
  await s.act(s.link);
  await s.saveRoute(s.outgoing());
  await s.writeRecord();
  await worker().drain();
  const old = (await s.inbox(b)).items[0];
  await s.writeRecord();
  await expandDeliveries(db, 'changes');
  const pending = await claimDelivery(db);
  if (!pending) throw new Error('No pending claim');
  await s.enroll(s.enrollment.policyVersion, {
    policy: { ...s.policy, enabled: false },
  });
  await worker().execute(pending);
  await worker().drain();
  t.is(await tickets.open(account, old.id), null);
  t.is((await s.inbox(b)).unread, 0);
  t.false(await tickets.claimAlert(account, 'desktop'));
  t.is(s.transport.callCount, 1);
  await new ExtensionMaintenance(db, tickets).sweep();
  t.deepEqual(
    await db.$queryRaw`SELECT id FROM extension_record_routes WHERE owner_id=${account} AND kind='follow'`,
    []
  );
});

for (const first of ['changes', 'effects'] as const) {
  test(
    'record delivery keeps one logical inbox alert and a scoped scheduled request when expanding ' +
      first +
      ' first',
    async t => {
      const s = await deliveryFixture(t);
      const { a, b, db, tickets, transport, worker, account } = s;
      const endpoint = await s.act(s.link);
      await s.saveRoute(s.outgoing());
      await s.saveRoute(s.follow({ actions: ['scheduled'] }), a);
      await s.saveRoute(s.follow({ actions: ['create', 'scheduled'] }), b);
      const grant = async () => ({
        ...s.scope,
        type: 'entry',
        version: 1,
        authority: await s.lease(a),
      });
      const change = {
        kind: 'schedule',
        id: randomUUID(),
        draft: {
          version: 1,
          startAt: Date.now() - 1000,
          expiresAt: Date.now() + 3600000,
          timeZone: 'UTC',
          attempts: 2,
          missed: 'latest',
          steps: [
            {
              kind: 'create',
              values: { code: 'created', estimate: 7, private: 'classified' },
            },
            { kind: 'notify', from: 0 },
            {
              kind: 'request',
              from: 0,
              fields: ['estimate'],
              connection: endpoint.id,
            },
          ],
        },
      };
      const reviewed = unwrapResponse(
        t,
        await realtimeRequest(a, 'workspace.records.jobs', {
          ...(await grant()),
          task: { action: 'job-plan', change },
        })
      ).result;
      if (reviewed.status !== 'review')
        throw new Error('Review refused: ' + JSON.stringify(reviewed));
      const stored = unwrapResponse(
        t,
        await realtimeRequest(a, 'workspace.records.jobs.apply', {
          ...(await grant()),
          task: { action: 'job-apply', change },
          review: reviewed.review,
        })
      ).result;
      t.is(stored.status, 'saved');
      const jobs = new ExtensionJobWorker(
        db,
        app.get(ExtensionAuthority),
        app.get(ExtensionRecords),
        app.get(RecordConnections)
      );
      const cron =
        first === 'effects' && globalThis.env.isWorker
          ? app.get(SchedulerRegistry)
          : undefined;
      if (cron) await cron.getCronJob('extensions.jobs.drain').fireOnTick();
      else t.deepEqual(await jobs.drain(), { queued: 1, attempted: 1 });
      const [created] = await db.$queryRaw<
        { record_id: string; revision: string; event_id: string }[]
      >`SELECT record_id,revision,event_id FROM extension_record_audit WHERE workspace_id=${s.workspaceId}`;
      if (first === 'effects')
        t.is(
          (
            await s.run(
              a,
              s.save(
                created.record_id,
                { private: 'changed' },
                created.revision
              )
            )
          ).status,
          'ok'
        );
      for (const socket of [a, b, s.c, s.other]) socket.disconnect();
      await expandDeliveries(db, first);
      await expandDeliveries(db, first === 'changes' ? 'effects' : 'changes');
      if (cron) {
        await cron.getCronJob('extensions.delivery.drain').fireOnTick();
        await cron.getCronJob('extensions.retention.sweep').fireOnTick();
      }
      await Promise.all([worker().drain(), worker().drain()]);
      const reader = await tickets.list(account(b));
      t.is(reader.unread, 1);
      const detail = await tickets.open(account(b), reader.items[0].id);
      t.is(detail?.id, created.record_id);
      t.is(detail?.values?.private, undefined);
      // Scheduled-only actions are pinned to the original version. A separate
      // create subscription survives a later change, even if effects ran first.
      t.is(
        (await tickets.list(account(a))).unread,
        first === 'changes' ? 1 : 0
      );
      t.is(transport.callCount, first === 'changes' ? 1 : 0);
      if (first === 'changes') {
        const event = JSON.parse(transport.firstCall.args[2]);
        t.is(event.eventId, created.event_id);
        t.is(event.action, 'scheduled');
        t.deepEqual(event.values, { estimate: 7 });
      }
      t.deepEqual(
        await db.$queryRaw`SELECT channel FROM extension_record_deliveries WHERE event_id=${created.event_id}::uuid
    AND channel='request'`,
        [{ channel: 'request' }]
      );
    }
  );
}

test('record delivery defers quota overflow, expires late alerts and removes old metadata in bounded sweeps', async t => {
  const s = await deliveryFixture(t);
  const { a, db, workspaceId, tickets } = s;
  await s.saveRoute(
    s.follow({ channels: ['inbox', 'mobile', 'desktop', 'email'] })
  );
  await s.writeRecord();
  await db.$executeRaw`INSERT INTO extension_delivery_days(workspace_id,day,used) VALUES(${workspaceId},(now() AT TIME ZONE 'UTC')::date,8192)`;
  t.is(await expandDeliveries(db, 'changes'), 0);
  t.is((await s.inbox(a)).unread, 0);
  const [delayed] = await db.$queryRaw<
    { waiting: boolean }[]
  >`SELECT o.available_at>now() AS waiting FROM extension_change_outbox o
 JOIN extension_record_events e ON e.event_id=o.event_id WHERE e.workspace_id=${workspaceId}`;
  t.true(delayed.waiting);
  const [usage] = await db.$queryRaw<{ used: number }[]>`SELECT used
    FROM extension_delivery_days WHERE workspace_id=${workspaceId}`;
  t.is(usage.used, 8192);
  await db.$executeRaw`UPDATE extension_delivery_days SET used=0 WHERE workspace_id=${workspaceId}`;
  await db.$executeRaw`UPDATE extension_change_outbox o SET available_at=now() FROM extension_record_events e WHERE e.event_id=o.event_id AND e.workspace_id=${workspaceId}`;
  await db.$executeRaw`UPDATE extension_record_events SET occurred_at=now()-interval '23 hours' WHERE workspace_id=${workspaceId}`;
  await s.worker().drain();
  const user = s.account(a);
  t.is((await tickets.list(user)).unread, 1);
  const [age] = await db.$queryRaw<
    { old: boolean }[]
  >`SELECT max(created_at)<now()-interval '22 hours' AS old FROM extension_record_deliveries WHERE workspace_id=${workspaceId}`;
  t.true(age.old);
  await db.$executeRaw`UPDATE extension_record_deliveries SET created_at=now()-interval '2 days' WHERE workspace_id=${workspaceId}`;
  t.false(await tickets.claimAlert(user, 'mobile'));
  const maintenance = new ExtensionMaintenance(db, tickets);
  await maintenance.sweep();
  const items = (await s.log('follow')).items;
  t.is(items.filter(item => item.state === 'expired').length, 3);
  await db.$executeRaw`UPDATE extension_record_deliveries SET created_at=now()-interval '31 days' WHERE workspace_id=${workspaceId}`;
  await maintenance.sweep();
  t.is((await tickets.list(user)).unread, 0);
  t.deepEqual(
    await db.$queryRaw`SELECT id FROM extension_record_deliveries WHERE workspace_id=${workspaceId}`,
    []
  );
});

test('record delivery refuses an inactive rule before offering mute and still permits explicit cleanup', async t => {
  const s = await deliveryFixture(t);
  await s.act(s.link);
  const route = await s.saveRoute(s.outgoing());
  await s.enroll(s.enrollment.policyVersion);
  const list = await s.requestRoute(s.a, { action: 'routes', kind: 'send' });
  if (list.status !== 'routes') throw new Error('Missing routes');
  t.is(list.items[0].state, 'inactive');
  t.is(list.items[0].settings, undefined);
  const ref = { id: route.id, revision: route.revision, kind: 'send' };
  t.deepEqual(await s.reviewRoute({ ...ref, action: 'mute' }), {
    status: 'error',
    code: 'stale',
  });
  const [stored] = await s.db.$queryRaw<
    { revision: string }[]
  >`SELECT revision FROM extension_record_routes WHERE id=${route.id}::uuid`;
  t.is(stored.revision, route.revision);
  const remove = { ...ref, action: 'remove' };
  const review = await s.reviewRoute(remove);
  if (review.status !== 'review') throw new Error('Missing approval');
  t.is((await s.publish(remove, review.review)).status, 'removed');
});

test('structured records jobs drain two waves at capacity with competing workers and all clients closed', async t => {
  const s = await jobFixture(t);
  const capacity = 32;
  // Make real, reviewed schedules. At most one wave can be active at once.
  const enqueue = async (wave: number) => {
    for (let i = 0; i < capacity; i++) {
      await s.runChange(
        s.schedule([
          { kind: 'create', values: { code: 'batch-' + wave + '-' + i } },
          { kind: 'notify', from: 0 },
        ])
      );
    }
  };
  const drain = async () => {
    const start = performance.now();
    const workers = [s.worker(), s.worker()];
    let queued = 0;
    let attempted = 0;
    for (let pass = 0; pass < 4; pass++) {
      const pair = await Promise.all(workers.map(worker => worker.drain()));
      for (const batch of pair) {
        t.true(batch.queued <= 16 && batch.attempted <= 16);
        queued += batch.queued;
        attempted += batch.attempted;
      }
      if (pair.every(batch => !batch.queued && !batch.attempted)) break;
    }
    t.is(queued, capacity);
    t.is(attempted, capacity);
    return Math.round(performance.now() - start);
  };
  await enqueue(1);
  const excess = await s.reviewJob(
    s.schedule([{ kind: 'create', values: { code: 'extra' } }])
  );
  t.deepEqual(excess, { status: 'error', code: 'limit' });
  const first = await drain();
  await enqueue(2);
  for (const client of [s.a, s.b, s.c, s.other]) client.disconnect();
  const second = await drain();
  t.log(
    'Two job workers, 32 reviewed schedules per wave, drain ms',
    first,
    second
  );
  const [results] = await s.db.$queryRaw<
    {
      jobs: number;
      operations: number;
      effects: number;
      records: number;
    }[]
  >`SELECT count(*)::int AS jobs, count(DISTINCT j.operation_id)::int AS operations,
    (SELECT count(*)::int FROM extension_job_effects x JOIN extension_jobs j1 ON j1.id=x.job_id
     JOIN extension_schedules s1 ON s1.id=j1.schedule_id WHERE s1.workspace_id=${s.workspaceId}) AS effects,
    (SELECT count(*)::int FROM extension_records WHERE workspace_id=${s.workspaceId}) AS records
    FROM extension_jobs j JOIN extension_schedules s ON s.id=j.schedule_id
    WHERE s.workspace_id=${s.workspaceId} AND j.state='completed' AND j.attempts=1`;
  t.deepEqual(results, { jobs: 64, operations: 64, effects: 64, records: 64 });
});

test('record delivery drains a backlog in bounded passes with two workers and pages every recipient exactly once', async t => {
  const s = await deliveryFixture(t);
  await s.saveRoute(s.follow());
  await s.saveRoute(s.follow(), s.b);
  for (let batch = 0; batch < 8; batch++) {
    const transaction = {
      retryKey: createRetryKey(),
      operations: Array.from({ length: 16 }, (_, index) => ({
        type: 'entry',
        version: 1,
        id: randomUUID(),
        values: { code: 'burst-' + batch + '-' + index, estimate: index },
      })),
    };
    const plan = await s.transaction(s.a, { action: 'plan', transaction });
    if (plan.status !== 'review')
      throw new Error('Review refused: ' + JSON.stringify(plan));
    const reply = await s.transaction(
      s.a,
      { action: 'commit', transaction },
      plan.review
    );
    t.is(reply.status, 'committed');
  }
  t.is((await s.inbox(s.b)).unread, 0);
  const workers = [s.worker(), s.worker()];
  const start = performance.now();
  let total = 0;
  for (let pass = 0; pass < 8; pass++) {
    const counts = await Promise.all(workers.map(worker => worker.drain()));
    for (const count of counts) {
      t.true(count <= 64);
      total += count;
    }
    if (!counts.some(Boolean)) break;
    if (!pass) t.true(total < 256);
  }
  t.log(
    'Two delivery workers, 128 changes, 256 inbox entries, drain ms',
    Math.round(performance.now() - start)
  );
  t.is(total, 256);
  t.is(s.signal.callCount, 256);
  t.is(s.transport.callCount, 0);
  t.is(s.email.callCount, 0);
  for (const client of [s.a, s.b]) {
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 8; page++) {
      const inbox = await s.inbox(client, { first: 16, after });
      t.is(inbox.unread, 128);
      t.is(inbox.items.length, 16);
      for (const row of inbox.items) seen.add(row.id);
      t.is(seen.size, (page + 1) * 16);
      after = inbox.next;
      t.is(!!after, page < 7);
    }
  }
  const [charged] = await s.db.$queryRaw<
    { used: number }[]
  >`SELECT sum(used)::int AS used
    FROM extension_delivery_days WHERE workspace_id=${s.workspaceId}`;
  t.is(charged.used, 256);
});

for (const sameBatch of [true, false]) {
  test(
    'record delivery keeps the last daily slot after deferring a whole two-recipient source in ' +
      (sameBatch ? 'one batch' : 'two batches'),
    async t => {
      const s = await deliveryFixture(t);
      const { db, workspaceId } = s;
      const original = await s.writeRecord();
      await s.saveRoute(s.follow());
      await s.saveRoute(s.follow({ actions: ['update'] }), s.b);
      await s.worker().drain();
      await db.$executeRaw`INSERT INTO extension_delivery_days(workspace_id,day,used)
    VALUES(${workspaceId},(now() AT TIME ZONE 'UTC')::date,8191)
    ON CONFLICT(workspace_id,day) DO UPDATE SET used=8191`;
      t.is(
        (
          await s.run(
            s.a,
            s.save(original.id, { estimate: 12 }, original.version)
          )
        ).status,
        'ok'
      );
      if (!sameBatch) {
        await s.worker().drain();
        t.is((await s.inbox(s.a)).unread, 0);
        t.is((await s.inbox(s.b)).unread, 0);
      }
      await s.writeRecord();
      await Promise.all([s.worker().drain(), s.worker().drain()]);
      t.is((await s.inbox(s.a)).unread, 1);
      t.is((await s.inbox(s.b)).unread, 0);
      const [usage] = await db.$queryRaw<{ used: number }[]>`SELECT used
    FROM extension_delivery_days WHERE workspace_id=${workspaceId}`;
      t.is(usage.used, 8192);
      // Start the next day with the entire multi-recipient event still queued.
      await db.$executeRaw`UPDATE extension_delivery_days SET used=0 WHERE workspace_id=${workspaceId}`;
      await db.$executeRaw`UPDATE extension_change_outbox o SET available_at=now() FROM extension_record_events e
    WHERE e.event_id=o.event_id AND e.workspace_id=${workspaceId}`;
      await Promise.all([s.worker().drain(), s.worker().drain()]);
      t.is((await s.inbox(s.a)).unread, 2);
      t.is((await s.inbox(s.b)).unread, 1);
    }
  );
}

test('record delivery resets at UTC midnight even when the database session changes clocks', async t => {
  const db = app.get(PrismaClient);
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL TIME ZONE 'America/New_York'`;
    const rows = await tx.$queryRaw<
      { reset: Date }[]
    >`SELECT ${nextDeliveryDay(Prisma.sql`instant`)} AS reset
      FROM (VALUES ('2026-03-08 12:00:00+00'::timestamptz), ('2026-11-01 12:00:00+00'::timestamptz)) d(instant)
      ORDER BY instant`;
    t.deepEqual(
      rows.map(row => row.reset.toISOString()),
      ['2026-03-09T00:00:00.000Z', '2026-11-02T00:00:00.000Z']
    );
  });
});

test('record delivery admits a single initial delivery across two competing full batches at the daily limit', async t => {
  const s = await deliveryFixture(t);
  const { db, workspaceId } = s;
  await s.saveRoute(s.follow());
  for (let i = 0; i < 64; i++) await s.writeRecord();
  const used = async () => {
    const [day] = await db.$queryRaw<
      { used: number }[]
    >`SELECT used FROM extension_delivery_days WHERE workspace_id=${workspaceId} AND day=(now() AT TIME ZONE 'UTC')::date`;
    return day.used;
  };
  await db.$executeRaw`INSERT INTO extension_delivery_days(workspace_id,day,used)
    VALUES(${workspaceId},(now() AT TIME ZONE 'UTC')::date,8191)`;
  // Each worker can take at most 32 of the 64 sources. Neither is allowed
  // to debit the remaining slot based on a stale read of the counter.
  const admitted = await Promise.all([
    expandDeliveries(db, 'changes'),
    expandDeliveries(db, 'changes'),
  ]);
  t.deepEqual(
    admitted.sort((a, b) => a - b),
    [0, 1]
  );
  t.is(await used(), 8192);
  const [delayed] = await db.$queryRaw<
    { pending: number }[]
  >`SELECT count(*)::int AS pending FROM extension_change_outbox o
    JOIN extension_record_events e ON e.event_id=o.event_id
    WHERE e.workspace_id=${workspaceId} AND o.available_at=${nextDeliveryDay(Prisma.sql`now()`)}`;
  t.is(delayed.pending, 63);
  await Promise.all([s.worker().drain(), s.worker().drain()]);
  t.is((await s.inbox(s.a)).unread, 1);
  t.is(s.signal.callCount, 1);
  t.is(await used(), 8192);
});
