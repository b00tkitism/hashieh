import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { loadModule } from './load-module.mjs';
import { i18n, uiFixture } from './ui-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'notes.read',
  members = 'members.read';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  missing = { code: 'not_found' };
const rows = () => [
  { id: 'one', label: 'نور · Light', detail: 'First' },
  { id: 'two', label: 'نور · Light', detail: 'Second' },
  { id: 'disabled', label: 'Disabled', disabled: true },
];

async function controls(t, cloud = true) {
  const s = await setupWorkbench(t, cloud, [read, 'workspace.write', members]);
  s.server.people = ({ memberId }, audience) => ({
    ...audience,
    members:
      !memberId || memberId === 'active'
        ? [{ id: 'active', name: 'محمد', email: 'private@test.invalid' }]
        : [],
    hasMore: false,
  });
  const id = await s.ctx.docs.create(s.ws, { title: 'Control note · متن' });
  const ui = s.ctx.ui.controls;
  return { ...s, ui, id };
}

test('badges render text only and announce replacements, including on RTL pages', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const badge = p.ui.controls.badge('مرحله', { tone: 'warning' });
  assert.equal(badge.getAttribute('role'), 'status');
  assert.equal(badge.getAttribute('aria-atomic'), 'true');
  assert.equal(badge.dataset.tone, 'warning');
  badge.set('<em>Visible</em>');
  assert.equal(badge.textContent, '<em>Visible</em>');
  assert(!badge.querySelector('em'));
  assert.equal(badge.dataset.tone, 'warning');
  badge.set('Done', 'success');
  assert.equal(badge.dataset.tone, 'success');
  for (const bad of ['bad', 'constructor', '__proto__', null])
    assert.throws(() => badge.set('Other', bad), invalid);
  assert.equal(badge.textContent, 'Done');
  p.lifetime.dispose();
  badge.set('After stop');
  assert.equal(badge.textContent, 'Done');
});

test('named controls reject empty labels, duplicate IDs, malformed properties and unbounded input', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const ui = p.ui.controls;
  for (const label of ['', null, ' ', 'x'.repeat(257)]) {
    assert.throws(() => ui.badge(label), invalid);
    assert.throws(() => ui.picker(label, rows()), invalid);
  }
  for (const items of [
    null,
    [null],
    [...rows(), ...rows()],
    [{ id: 'ok', label: '' }],
    [{ id: 'test', label: 'valid', disabled: 'yes' }],
    Array.from({ length: 2049 }, (_, i) => ({
      id: String(i),
      label: 'choice',
    })),
  ])
    assert.throws(() => ui.picker('Choices', items), invalid);
  for (const options of [
    { signal: {} },
    { disabled: 1 },
    { onChange: 'bad' },
    null,
  ]) {
    assert.throws(() => ui.picker('Choices', rows(), options), invalid);
  }
});

test('choice IDs disambiguate equal labels and setting, disabling, clearing or disposing never triggers a user callback', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const changed = [],
    original = rows();
  const picker = p.ui.controls.picker('Choice', original, {
    onChange: id => changed.push(id),
  });
  original[0].label = 'mutated';
  assert.equal(picker.getAttribute('role'), 'group');
  assert.equal(picker.value, null);
  await picker.set('one');
  assert.equal(picker.value, 'one');
  assert(picker.textContent.includes('نور'));
  assert(!picker.textContent.includes('mutated'));
  await assert.rejects(picker.set('disabled'), missing);
  await assert.rejects(picker.set('removed'), missing);
  await assert.rejects(picker.set(undefined), invalid);
  assert.equal(picker.value, 'one');
  assert.throws(() => {
    picker.disabled = 12;
  }, invalid);
  picker.disabled = true;
  assert.equal(await picker.choose(), false);
  await picker.set(null);
  assert.equal(picker.value, null);
  assert.deepEqual(changed, []);
  picker.dispose();
  assert(picker.signal.aborted);
  await assert.rejects(picker.set('two'));
});

test('choice popup suppresses duplicate requests, cancels on disable, and clears on lifetime end', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const calls = [];
  const picker = p.ui.controls.picker('Choice', rows(), {
    onChange: id => calls.push(id),
  });
  p.document.body.append(picker);
  const waiting = picker.choose();
  await assert.rejects(picker.choose(), { code: 'busy' });
  await assert.rejects(picker.set('one'), { code: 'busy' });
  picker.disabled = true;
  await assert.rejects(waiting, { name: 'AbortError' });
  assert(!p.document.querySelector('dialog[open]'));
  picker.disabled = false;
  const selected = picker.choose();
  const buttons = p.document.querySelectorAll(
    'dialog[open] .ext-options button'
  );
  assert.equal(buttons.length, 3);
  assert(buttons[2].disabled);
  buttons[1].click();
  assert.equal(await selected, true);
  assert.deepEqual(calls, ['two']);
  p.lifetime.dispose();
  assert.equal(picker.value, null);
  assert(picker.disabled && picker.signal.aborted);
});

test('existing native date and progress controls compose with the new controls and respect stop', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const events = [];
  const date = p.ui.controls.date('Day', {
    min: '2026-03-01',
    max: '2026-04-04',
    value: '2026-03-04',
    onChange: v => events.push(v),
  });
  const progress = p.ui.controls.progress('Status');
  assert(!progress.hasAttribute('value'));
  assert.equal(date.type, 'date');
  assert.equal(date.min, '2026-03-01');
  date.value = '2026-03-08';
  date.dispatchEvent(new p.window.Event('change'));
  progress.set(3, 4);
  assert.equal(progress.getAttribute('aria-label'), 'Status');
  assert.equal(progress.value, 3);
  assert.equal(progress.max, 4);
  progress.set();
  assert(!progress.hasAttribute('value'));
  p.lifetime.dispose();
  date.dispatchEvent(new p.window.Event('change'));
  progress.set(2);
  assert.deepEqual(events, ['2026-03-08']);
  assert(!progress.hasAttribute('value'));
});

test('local relationship labels are refreshed by ID and invalidated by metadata changes or trash', async t => {
  const s = await controls(t, false);
  assert(s.ctx.env.supports('shared-controls'));
  const note = s.ui.relationship(s.ws, 'Related');
  assert.throws(() => s.ui.person(s.ws, 'Owner'), { code: 'unavailable' });
  await note.set(s.id);
  assert.equal(note.value, s.id);
  assert(note.textContent.includes('Control note'));
  await s.ctx.docs.updateMeta(s.ws, s.id, { title: 'Changed' });
  await setImmediate();
  assert.equal(note.value, null);
  assert(!note.textContent.includes('Control note'));
  await note.set(s.id);
  assert(note.textContent.includes('Changed'));
  await s.ctx.docs.trash(s.ws, s.id);
  await setImmediate();
  assert.equal(note.value, null);
  await assert.rejects(note.set(s.id), missing);
  note.dispose();
});

test('cloud members are checked by ID, never expose addresses and clear on membership invalidation', async t => {
  const s = await controls(t);
  const member = s.ui.person(s.ws, 'Owner');
  await member.set('active');
  assert.equal(member.value, 'active');
  assert(member.textContent.includes('محمد'));
  assert(!member.textContent.includes('private'));
  await assert.rejects(member.set('departed'), missing);
  await assert.rejects(member.set('../bad'), invalid);
  s.topic('workspace.members.changed').next({ changed: true });
  assert(member.signal.aborted);
  assert.equal(member.value, null);
  assert(!member.textContent.includes('محمد'));
  assert(!s.topic('workspace.access.changed').observed);
});

test('member and note grants are separate and revoke existing choices and outstanding calls', async t => {
  const s = await controls(t);
  const member = s.ui.person(s.ws, 'Owner');
  const note = s.ui.relationship(s.ws, 'Related');
  await member.set('active');
  await note.set(s.id);
  s.grant(members, false);
  assert(member.signal.aborted);
  assert(!note.signal.aborted);
  assert.equal(note.value, s.id);
  assert.throws(() => s.ui.person(s.ws, 'Owner'), denied);
  s.grant(read, false);
  assert(note.signal.aborted);
  assert.equal(note.value, null);
  assert.throws(() => s.ui.relationship(s.ws, 'Related'), denied);
  assert(!s.topic('workspace.members.changed').observed);
  assert(!s.topic('doc.grants.changed').observed);
});

test('read-only collaborator choices recheck the document and fail closed on missing IDs, actor mismatch or stale access', async t => {
  const s = await controls(t);
  s.binding.set(s.workspace, undefined, true);
  s.server.access.role = 'Collaborator';
  const note = s.ui.relationship(s.ws, 'Related');
  await note.set(s.id);
  s.topic('doc.grants.changed').next({ changed: true });
  assert.equal(note.value, null);
  assert(!note.textContent.includes('Control note'));
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(note.set(s.id), missing);
  s.server.actor = 'other';
  await assert.rejects(note.set(s.id), denied);
  assert.equal(note.value, null);
  note.dispose();
  assert(!s.topic('doc.grants.changed').observed);
});

test('late replies cannot repopulate after document revocation, user cancellation or account switch', async t => {
  for (const reason of ['doc', 'caller', 'account']) {
    const s = await controls(t);
    const started = Promise.withResolvers(),
      release = Promise.withResolvers();
    s.server.before = name => {
      if (name === 'workspace.documents.page') {
        started.resolve();
        return release.promise;
      }
    };
    const end = new AbortController();
    const note = s.ui.relationship(s.ws, 'Related', { signal: end.signal });
    const pending = note.set(s.id);
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail('Permission skipped')),
    ]);
    if (reason === 'doc')
      s.topic('doc.share-state.changed').next({ changed: true });
    if (reason === 'caller') end.abort();
    if (reason === 'account')
      s.server.account$.next({ id: 'other', label: 'Other' });
    release.resolve();
    await assert.rejects(pending);
    await setImmediate();
    assert.equal(note.value, null);
    assert(!note.textContent.includes('Control note'));
    note.dispose();
    assert(!s.topic('doc.share-state.changed').observed);
  }
});

test('member choices need live workspace read and member-list access', async t => {
  const s = await controls(t);
  const picker = s.ui.person(s.ws, 'Assigned');
  await picker.set('active');
  assert.equal(picker.value, 'active');
  s.server.access.permissions.Workspace_Users_Read = false;
  await assert.rejects(picker.set('active'), denied);
  assert.equal(picker.value, null);
  assert(!picker.textContent.includes('محمد'));
  s.server.access.permissions.Workspace_Users_Read = true;
  s.server.access.permissions.Workspace_Read = false;
  await assert.rejects(picker.set('active'), denied);
  assert.equal(picker.value, null);
  assert(!picker.textContent.includes('محمد'));
  picker.dispose();
});

test('interactive verification failures remove stale labels while cancellation and unrelated missing IDs preserve them', async t => {
  const p = await uiFixture();
  t.after(p.dispose);
  const { sharedControls, PluginError } = await loadModule(
    './shared-controls-fixture.ts',
    p,
    { '@affine/i18n': i18n }
  );
  const end = new AbortController();
  let missing = false;
  const resolve = async id => {
    if (id !== 'active' || missing)
      throw new PluginError('not_found', 'Unavailable');
    return { id, label: 'Sensitive' };
  };
  const source = () => ({
    signal: end.signal,
    resolve,
    choose: async () => (missing ? resolve('active') : null),
  });
  const controls = sharedControls(p.lifetime, source);
  for (const kind of ['person', 'relationship']) {
    missing = false;
    const field = controls[kind]({ id: 'workspace' }, 'Example');
    await field.set('active');
    await assert.rejects(field.set('other'), { code: 'not_found' });
    assert.equal(await field.choose(), false);
    assert.equal(field.value, 'active');
    missing = true;
    await assert.rejects(field.choose(), { code: 'not_found' });
    assert.equal(field.value, null);
    assert(!field.textContent.includes('Sensitive'));
    missing = false;
    await field.set('active');
    let observed;
    field.signal.addEventListener('abort', () => {
      observed = [field.value, field.textContent];
    });
    field.dispose();
    assert.equal(observed[0], null);
    assert(!observed[1].includes('Sensitive'));
  }
});
