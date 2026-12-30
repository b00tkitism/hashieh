import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app, sync } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'templates.read',
  change = 'templates.manage',
  notes = 'notes.read',
  write = 'workspace.write';
const none = { status: 'none' };
const hidden = { status: 'unavailable' };
const set = id => ({ status: 'set', id });
async function setup(
  t,
  {
    cloud = false,
    capabilities = [notes, write, read, change],
    review = async () => true,
    ...extra
  } = {}
) {
  const prompts = [];
  const space = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities },
    review: async p => {
      prompts.push(p);
      return review(p);
    },
    ...extra,
  });
  const { ctx, ws, scope, server } = space;
  server.catalog = ({ only }, scope) => ({
    ...scope,
    ids: only.toSorted(),
    hasMore: false,
  });
  return {
    ...space,
    prompts,
    native: scope.get(app.TemplateDocService).setting,
    create: (title, template = true) =>
      ctx.docs.create(ws, {
        title,
        template,
        blocks: [{ flavour: 'affine:paragraph', text: 'From ' + title }],
      }),
    defaults: options => ctx.templates.defaults(ws, options),
    request: (ref, patch, options) =>
      ctx.templates.requestDefaults(ws, ref, patch, options),
  };
}
test('change page and journal defaults by personal consent, edit the native values and use the journal fallback', async t => {
  const { ctx, ws, native, prompts, create, defaults, request } =
    await setup(t);
  assert(ctx.env.supports('template-defaults'));
  const page = await create('برنامه روزانه');
  const journal = await create('March');
  const initial = await defaults();
  assert(initial.version);
  assert.deepEqual(initial, {
    version: initial.version,
    page: none,
    journal: none,
    enabled: false,
  });
  const saved = await request(initial, { page, enabled: true, journal });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].kind, 'template-defaults');
  assert.deepEqual(prompts[0].after, {
    page: { id: page, name: 'برنامه روزانه' },
    journal: { id: journal, name: 'March' },
    enabled: true,
  });
  assert.equal(native.pageTemplateDocId$.value, page);
  assert.equal(native.journalTemplateDocId$.value, journal);
  assert.equal(native.enablePageTemplate$.value, true);
  assert.deepEqual(await defaults(), saved);
  assert.deepEqual(saved, {
    version: saved.version,
    page: set(page),
    journal: set(journal),
    enabled: true,
  });
  assert.notEqual(saved.version, initial.version);
  await assert.rejects(request(initial, { enabled: false }), { code: 'stale' });
  assert.equal(prompts.length, 1);
  const text = async date => {
    const id = await ctx.journals.ensure(ws, date);
    const doc = await ctx.docs.get(ws, id);
    try {
      return doc.blocks().find(b => b.flavour === 'affine:paragraph')?.text;
    } finally {
      doc.dispose();
    }
  };
  assert.equal(await text('2026-03-01'), 'From March');
  const cleared = await request(saved, { journal: null });
  assert.deepEqual(cleared.journal, none);
  assert.equal(native.journalTemplateDocId$.value, undefined);
  assert.equal(await text('2026-03-02'), 'From برنامه روزانه');
  native.togglePageTemplate(false);
  assert.equal((await defaults()).enabled, false);
  await assert.rejects(request(cleared, { page: null }), { code: 'stale' });
  const stopped = await request(await defaults(), { page: null });
  assert.deepEqual(stopped.page, none);
  assert.equal(native.pageTemplateDocId$.value, undefined);
});

test('declining is inert, replay asks again and personal changes never need shared writes', async t => {
  const { native, defaults, request, prompts } = await setup(t, {
    capabilities: [notes, read, change],
    review: async () => false,
  });
  const current = await defaults();
  for (let n = 0; n < 2; n++)
    assert.equal(await request(current, { enabled: true }), 'cancelled');
  assert.deepEqual(await defaults(), current);
  assert.equal(prompts.length, 2);
  assert.equal(native.enablePageTemplate$.value, undefined);
  const reader = await setup(t, { capabilities: [notes, read] });
  await assert.rejects(
    reader.request(await reader.defaults(), { enabled: true }),
    { code: 'missing_capability' }
  );
  for (const capabilities of [
    [notes, change],
    [read, change],
  ]) {
    const denied = await setup(t, { capabilities });
    await assert.rejects(denied.defaults(), { code: 'missing_capability' });
  }
});

test('unknown, non-template and unreadable targets never reach the consent screen or disclose their IDs', async t => {
  const { native, server, ws, create, defaults, request, prompts } =
    await setup(t, { cloud: true });
  const page = await create('Restricted name');
  const ordinary = await create('Normal', false);
  const current = await defaults();
  await assert.rejects(request(current, { page: ordinary }), {
    code: 'invalid',
  });
  await assert.rejects(request(current, { page: 'absent' }), {
    code: 'not_found',
  });
  for (const patch of [
    {},
    { page: '../invalid' },
    { enabled: 'true' },
    { another: true },
    { journal: ws.id },
  ]) {
    await assert.rejects(request(current, patch), { code: 'invalid' });
  }
  server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
  await assert.rejects(request(current, { page }), {
    code: 'permission_denied',
  });
  assert.equal(prompts.length, 0);
  native.updatePageTemplateDocId(page);
  const masked = await defaults();
  assert.deepEqual(masked.page, hidden);
  assert(!JSON.stringify(masked).includes(page));
  await assert.rejects(request(masked, { enabled: true }), {
    code: 'permission_denied',
  });
  const cleared = await request(masked, { page: null });
  assert.deepEqual(cleared.page, none);
  assert.equal(prompts.length, 1);
  assert(!JSON.stringify(prompts).includes('Restricted name'));
  assert(!JSON.stringify(prompts).includes(page));
  server.access.permissions.Workspace_Sync = false;
  await assert.rejects(defaults(), { code: 'permission_denied' });
});

test('remote edits, account changes and withdrawn grants while the user is deciding abort a pending default change', async t => {
  for (const reason of [
    'edited',
    'replaced',
    'renamed',
    'hidden',
    'revoked',
    'account',
    'abort',
  ]) {
    const wait = Promise.withResolvers(),
      answer = Promise.withResolvers();
    const { ctx, ws, native, server, host, create, defaults, request } =
      await setup(t, {
        cloud: true,
        review: async p => {
          wait.resolve(p);
          return answer.promise;
        },
      });
    const page = await create('Be careful');
    const before = await defaults();
    const controller = new AbortController();
    const pending = request(
      before,
      { page, enabled: true },
      { signal: controller.signal }
    );
    const prompt = await Promise.race([
      wait.promise,
      pending.then(() => assert.fail('silent change')),
    ]);
    if (reason === 'edited') native.updateJournalTemplateDocId(page);
    if (reason === 'replaced') {
      native.togglePageTemplate(true);
      native.togglePageTemplate(false);
    }
    if (reason === 'renamed')
      await ctx.docs.updateMeta(ws, page, { title: 'Changed' });
    if (reason === 'hidden')
      server.catalog = (_, scope) => ({ ...scope, ids: [], hasMore: false });
    if (reason === 'account') {
      server.account$.next({ id: 'bob' });
      server.account$.next({ id: 'alice' });
    }
    if (reason === 'revoked')
      host.grants.set(host.entries.get(plugin), [change], false);
    if (reason === 'abort') controller.abort();
    if (!['abort', 'account', 'revoked'].includes(reason)) answer.resolve(true);
    try {
      await assert.rejects(
        pending,
        reason === 'abort'
          ? { name: 'AbortError' }
          : {
              code:
                reason === 'account'
                  ? 'closed'
                  : ['revoked', 'hidden'].includes(reason)
                    ? 'permission_denied'
                    : 'stale',
            }
      );
      assert(prompt.signal.aborted);
      assert.equal(native.pageTemplateDocId$.value, undefined);
    } finally {
      answer.resolve(true);
    }
  }
});

test('a change to another field does not rewrite a supplied but unchanged page or toggle', async t => {
  const { create, request, defaults, scope } = await setup(t);
  const page = await create('First');
  const journal = await create('Second');
  const before = await request(await defaults(), { page, enabled: true });
  const db = scope.get(app.WorkspaceDBService).userdataDB$.value;
  const previous = db.settings.get('templateDoc.pageTemplateId').value;
  const toggle = db.settings.get('templateDoc.enablePageTemplate').value;
  const result = await request(before, { page, enabled: true, journal });
  assert.deepEqual(result.journal, set(journal));
  assert.equal(db.settings.get('templateDoc.pageTemplateId').value, previous);
  assert.equal(db.settings.get('templateDoc.enablePageTemplate').value, toggle);
});

test('losing read access while a different default is saving masks the previous template', async t => {
  const { create, request, defaults, server, host, workspace } = await setup(
    t,
    { cloud: true }
  );
  const page = await create('No longer readable');
  const journal = await create('Personal journal');
  const before = await request(await defaults(), { page, enabled: true });
  const native = host.binding.documents(workspace);
  const saved = native.saved.bind(native);
  native.saved = async (...args) => {
    await saved(...args);
    server.catalog = ({ only }, scope) => ({
      ...scope,
      ids: only.filter(id => id !== page).toSorted(),
      hasMore: false,
    });
  };
  const result = await request(before, { journal });
  assert.deepEqual(result.page, hidden);
  assert.deepEqual(result.journal, set(journal));
  assert(!JSON.stringify(result).includes(page));
});

test('native edits from different devices retain unrelated fields and read old settings until each field changes', async t => {
  const first = await setup(t);
  const db = first.scope.get(app.WorkspaceDBService).userdataDB$.value;
  db.settings.create({
    key: 'templateDoc',
    value: {
      enablePageTemplate: true,
      pageTemplateId: 'old',
      journalTemplateId: 'old',
    },
  });
  const second = await setup(t, { from: first });
  sync(first, second);
  assert.equal(first.native.pageTemplateDocId$.value, 'old');
  assert.equal(second.native.journalTemplateDocId$.value, 'old');
  first.native.updatePageTemplateDocId('different-page');
  second.native.updateJournalTemplateDocId('different-journal');
  sync(first, second);
  for (const space of [first, second]) {
    assert.equal(space.native.pageTemplateDocId$.value, 'different-page');
    assert.equal(space.native.journalTemplateDocId$.value, 'different-journal');
    assert.equal(space.native.enablePageTemplate$.value, true);
  }
  first.native.updatePageTemplateDocId();
  second.native.togglePageTemplate(false);
  sync(first, second);
  for (const space of [first, second]) {
    assert.equal(space.native.pageTemplateDocId$.value, undefined);
    assert.equal(space.native.journalTemplateDocId$.value, 'different-journal');
    assert.equal(space.native.enablePageTemplate$.value, false);
  }
});
