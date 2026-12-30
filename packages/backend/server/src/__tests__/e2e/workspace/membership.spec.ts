import { randomUUID } from 'node:crypto';

import { WorkspaceMemberStatus } from '@affine/graphql';
import type { MembershipChange, MembershipReview } from '@affine/realtime';
import { PrismaClient } from '@prisma/client';

import { EntitlementService } from '../../../core/entitlement';
import { WorkspaceRole } from '../../../models';
import { SubscriptionPlan } from '../../../plugins/payment/types';
import { Mockers } from '../../mocks';
import { app, e2e } from '../test';

async function setup(team = false) {
  const owner = await app.create(Mockers.User);
  const { id: workspaceId } = await app.create(Mockers.Workspace, { owner });
  if (team)
    await app.get(EntitlementService).upsertAdminGrant({
      targetType: 'workspace',
      targetId: workspaceId,
      plan: SubscriptionPlan.Team,
      quantity: 12,
    });
  const db = app.get(PrismaClient);
  const path = '/api/workspaces/' + workspaceId + '/membership';
  const post = async (input: object, accountId = owner.id) => {
    const response = await app
      .POST(path)
      .send({ accountId, ...input })
      .expect('cache-control', /no-store/)
      .expect(200);
    return response.body;
  };
  const page = (after?: string) => post({ op: 'list', limit: 1, after });
  const prepare = (change: MembershipChange) => post({ op: 'review', change });
  const apply = (review: MembershipReview) => post({ op: 'apply', review });
  const member = async (type = WorkspaceRole.Collaborator) => {
    const user = await app.create(Mockers.User);
    await app.create(Mockers.WorkspaceUser, {
      workspaceId,
      userId: user.id,
      type,
    });
    return user;
  };
  const ask = async () => {
    const user = await app.create(Mockers.User);
    await app.create(Mockers.WorkspaceUser, {
      workspaceId,
      userId: user.id,
      status: WorkspaceMemberStatus.UnderReview,
      kind: 'link',
    });
    return user;
  };
  const get = (userId: string) =>
    app.models.workspaceUser.get(workspaceId, userId);
  await app.login(owner);
  return {
    owner,
    workspaceId,
    db,
    post,
    page,
    prepare,
    apply,
    member,
    ask,
    get,
  };
}

e2e(
  'membership sends one invitation through the ordinary service and keeps private fields out of pages',
  async t => {
    const { owner, workspaceId, page, prepare, apply, get } = await setup();
    const email = 'personal-' + randomUUID() + '@example.test';
    const before = app.mails.count('MemberInvitation');
    const { review } = await prepare({ action: 'invite', email });
    t.is(review.target, null);
    t.is(await app.models.user.getUserByEmail(email), null);
    t.is(app.mails.count('MemberInvitation'), before);
    t.deepEqual(await apply(review), {
      workspaceId,
      accountId: owner.id,
      applied: 'invite',
    });
    t.is((await app.mails.waitFor('MemberInvitation', 4000)).to, email);
    const recipient = (await app.models.user.getUserByEmail(email))!;
    const record = (await get(recipient.id))!;
    t.is(record.status, WorkspaceMemberStatus.Pending);
    const pending = await page();
    t.is(pending.items[0].userId, recipient.id);
    t.is(pending.items[0].name, '');
    t.is(pending.items[0].source, 'email');
    t.false(JSON.stringify(pending).includes(email.split('@')[0]));
    t.false(JSON.stringify(pending).includes(record.id));
    t.deepEqual(await apply(review), { error: 'stale' });
    t.deepEqual(await prepare({ action: 'approve', userId: recipient.id }), {
      error: 'stale',
    });
    const { review: cancel } = await prepare({
      action: 'remove',
      userId: recipient.id,
      pending: true,
    });
    t.is(cancel.target.email, email);
    t.false(JSON.stringify(cancel).includes(record.id));
    t.is((await apply(cancel)).applied, 'remove');
    t.is((await page()).items.length, 0);
    t.is(app.mails.count('MemberInvitation'), before + 1);
  }
);

e2e(
  'membership pages are bounded and require current management rights on this workspace',
  async t => {
    const { owner, page, post, ask, member } = await setup(true);
    const admin = await member(WorkspaceRole.Admin);
    const reader = await member();
    const outsider = await app.create(Mockers.User);
    const a = await ask();
    const b = await ask();
    const first = await page();
    t.true(first.more);
    t.is(first.items.length, 1);
    const next = await page(first.items[0].userId);
    t.false(next.more);
    t.deepEqual(
      [first.items[0].userId, next.items[0].userId],
      [a.id, b.id].sort()
    );
    t.false(JSON.stringify(first).includes('@'));
    for (const limit of [0, 51, 1.5]) {
      t.deepEqual(await post({ op: 'list', limit }), { error: 'invalid' });
    }
    await app.login(admin);
    t.deepEqual(await post({ op: 'list', limit: 1 }, admin.id), {
      ...first,
      accountId: admin.id,
    });
    for (const who of [reader, outsider]) {
      await app.login(who);
      for (const accountId of [owner.id, who.id]) {
        t.deepEqual(await post({ op: 'list', limit: 1 }, accountId), {
          error: 'permission_denied',
        });
        t.deepEqual(
          await post(
            {
              op: 'review',
              change: { action: 'remove', userId: a.id, pending: true },
            },
            accountId
          ),
          { error: 'permission_denied' }
        );
      }
    }
  }
);

e2e(
  'approving a request does not let a stale cancellation remove the new member',
  async t => {
    const { ask, prepare, apply, get, page } = await setup();
    const target = await ask();
    const userId = target.id;
    const { review: cancellation } = await prepare({
      action: 'remove',
      pending: true,
      userId,
    });
    const { review } = await prepare({ action: 'approve', userId });
    t.is(review.target.state, 'waiting_review');
    t.is(review.target.source, 'link');
    t.deepEqual(await prepare({ action: 'remove', pending: false, userId }), {
      error: 'stale',
    });
    const results = await Promise.all([apply(review), apply(review)]);
    t.is(results.filter(r => r.applied === 'approve').length, 1);
    t.is(results.filter(r => r.error === 'stale').length, 1);
    t.is(
      (await app.mails.waitFor('LinkInvitationApprove', 4000)).to,
      target.email
    );
    t.deepEqual(await apply(cancellation), { error: 'stale' });
    t.is((await get(userId))?.status, WorkspaceMemberStatus.Accepted);
    t.is((await page()).items.length, 0);
    const next = await ask();
    const declined = await prepare({
      action: 'remove',
      pending: true,
      userId: next.id,
    });
    t.is((await apply(declined.review)).applied, 'remove');
    t.is(
      (await app.mails.waitFor('LinkInvitationDecline', 4000)).to,
      next.email
    );
  }
);

e2e(
  'membership rechecks the exact recipient, age, status and permission on commit',
  async t => {
    const { owner, db, member, ask, prepare, apply, post, get, workspaceId } =
      await setup(true);
    const { id: userId } = await member();
    const pending = await ask();
    const action = { action: 'remove', userId, pending: false } as const;
    const { review } = await prepare(action);
    t.is(review.target.state, 'active');
    t.deepEqual(
      await apply({ ...review, reviewedAt: review.reviewedAt - 121000 }),
      { error: 'stale' }
    );
    t.deepEqual(await apply({ ...review, workspaceId: randomUUID() }), {
      error: 'permission_denied',
    });
    t.deepEqual(await apply({ ...review, accountId: randomUUID() }), {
      error: 'permission_denied',
    });
    t.deepEqual(
      await apply({ ...review, change: { ...action, userId: pending.id } }),
      { error: 'stale' }
    );
    await db.user.update({ where: { id: userId }, data: { name: 'نام تازه' } });
    t.deepEqual(await apply(review), { error: 'stale' });
    t.is((await get(userId))?.status, WorkspaceMemberStatus.Accepted);
    const updated = await prepare(action);
    t.is(updated.review.target.name, 'نام تازه');
    const { review: pendingReview } = await prepare({
      action: 'approve',
      userId: pending.id,
    });
    await db.user.update({
      where: { id: pending.id },
      data: { name: 'second name' },
    });
    t.deepEqual(await apply(pendingReview), { error: 'stale' });
    t.is((await get(pending.id))?.status, WorkspaceMemberStatus.UnderReview);
    const admin = await member(WorkspaceRole.Admin);
    await app.login(admin);
    const { review: former } = await post(
      { op: 'review', change: action },
      admin.id
    );
    t.is(former.accountId, admin.id);
    await app.models.workspaceUser.delete(workspaceId, admin.id);
    t.deepEqual(await post({ op: 'apply', review: former }, admin.id), {
      error: 'permission_denied',
    });
    await app.login(owner);
    const fresh = await prepare(action);
    t.is((await apply(fresh.review)).applied, 'remove');
    t.falsy(await get(userId));
    t.deepEqual(await apply(fresh.review), { error: 'stale' });
  }
);

e2e(
  'membership role changes respect administrator rights and never transfer ownership',
  async t => {
    const { owner, member, prepare, apply, get, post } = await setup(true);
    const { id: userId } = await member();
    const change = { action: 'role', userId, role: 'admin' } as const;
    t.deepEqual(
      await post({ op: 'review', change: { ...change, role: 'owner' } }),
      { error: 'invalid' }
    );
    t.deepEqual(await prepare({ ...change, userId: owner.id }), {
      error: 'permission_denied',
    });
    t.deepEqual(
      await prepare({ action: 'remove', userId: owner.id, pending: false }),
      { error: 'permission_denied' }
    );
    const { review: removal } = await prepare({
      action: 'remove',
      userId,
      pending: false,
    });
    const { review } = await prepare(change);
    t.is(review.target.role, 'member');
    t.is((await apply(review)).applied, 'role');
    t.is((await get(userId))?.type, WorkspaceRole.Admin);
    t.deepEqual(await apply(review), { error: 'stale' });
    t.deepEqual(await apply(removal), { error: 'stale' });
    const demote = await prepare({ ...change, role: 'member' });
    t.is((await apply(demote.review)).applied, 'role');
    t.is((await get(userId))?.type, WorkspaceRole.Collaborator);
  }
);

e2e(
  'membership invitations recheck the recipient, account and time before creating a user',
  async t => {
    const { prepare, apply, post, owner } = await setup();
    const email = randomUUID() + '@example.test';
    const { review } = await prepare({ action: 'invite', email });
    t.is(review.accountId, owner.id);
    t.deepEqual(
      await apply({ ...review, reviewedAt: review.reviewedAt - 121000 }),
      { error: 'stale' }
    );
    t.falsy(await app.models.user.getUserByEmail(email));
    t.deepEqual(
      await post({ op: 'review', change: { action: 'invite', email: 'bad' } }),
      { error: 'invalid' }
    );
    t.deepEqual(
      await post({
        op: 'review',
        change: { action: 'invite', email: email.toUpperCase() },
      }),
      { error: 'invalid' }
    );
    // A caller cannot check if an address has already joined without a
    // confirmation. Both previews must contain just the supplied address.
    const exists = await prepare({
      action: 'invite',
      email: owner.email.toLowerCase(),
    });
    t.is(exists.review?.target, null);
    t.deepEqual(await apply(exists.review), { error: 'stale' });
  }
);

e2e(
  'cancelling an invitation invalidates an older decision to send it, even for an existing account',
  async t => {
    const { workspaceId, prepare, apply, page } = await setup();
    const user = await app.create(Mockers.User);
    const email = user.email.toLowerCase();
    const { review: older } = await prepare({ action: 'invite', email });
    await app.create(Mockers.WorkspaceUser, {
      workspaceId,
      userId: user.id,
      status: WorkspaceMemberStatus.Pending,
      kind: 'email',
    });
    const { review: cancel } = await prepare({
      action: 'remove',
      userId: user.id,
      pending: true,
    });
    t.is((await apply(cancel)).applied, 'remove');
    t.deepEqual(await apply(older), { error: 'stale' });
    t.is((await page()).items.length, 0);
    const { review: fresh } = await prepare({ action: 'invite', email });
    t.is((await apply(fresh)).applied, 'invite');
  }
);

e2e(
  'a permitted team administrator can change and remove another administrator',
  async t => {
    const { post, member, get } = await setup(true);
    const admin = await member(WorkspaceRole.Admin);
    const { id: userId } = await member(WorkspaceRole.Admin);
    await app.login(admin);
    const act = async (change: MembershipChange) => {
      const preview = await post({ op: 'review', change }, admin.id);
      const result = await post(
        { op: 'apply', review: preview.review },
        admin.id
      );
      t.is(result.applied, change.action);
    };
    await act({ action: 'role', role: 'member', userId });
    t.is((await get(userId))?.type, WorkspaceRole.Collaborator);
    await act({ action: 'role', role: 'admin', userId });
    t.is((await get(userId))?.type, WorkspaceRole.Admin);
    await act({ action: 'remove', pending: false, userId });
    t.falsy(await get(userId));
  }
);

e2e(
  'reviewed invites and approvals refuse a full workspace without adding any seats',
  async t => {
    const { prepare, apply, member, ask, get } = await setup(true);
    for (let i = 0; i < 11; i++) await member();
    const { id: userId } = await ask();
    const email = randomUUID() + '@example.test';
    const { review: invite } = await prepare({ action: 'invite', email });
    t.deepEqual(await apply(invite), { error: 'limit' });
    t.falsy(await app.models.user.getUserByEmail(email));
    const { review: approve } = await prepare({ action: 'approve', userId });
    t.deepEqual(await apply(approve), { error: 'limit' });
    t.is((await get(userId))?.status, WorkspaceMemberStatus.UnderReview);
  }
);
