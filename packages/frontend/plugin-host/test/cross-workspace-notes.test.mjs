import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { setup } from './scoped-notes-fixture.mjs';

const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };

async function pair(t, fromCloud = false, toCloud = false) {
  const dst = await setup(t, toCloud, true);
  const src = await setup(t, fromCloud, true);
  const { binding, control } = dst;
  const rows = new BehaviorSubject(
    [dst, src].map(p => ({ id: p.ws.id, flavour: p.workspace.flavour }))
  );
  const providers = new Map(rows.value.map(row => [row.flavour, {}]));
  const remote = fromCloud ? src.server : dst.server;
  const servers = new BehaviorSubject(
    fromCloud || toCloud ? [{ ...remote, id: 'affine-cloud' }] : []
  );
  const names = new Map([
    [dst.ws.id, 'Destination'],
    [src.ws.id, 'Source'],
  ]);
  const history = [];
  const state = {
    chosen: true,
    opens: 0,
    ends: 0,
    copy: true,
    source: src.workspace,
  };
  const workspaces = {
    list: { workspaces$: rows },
    getWorkspaceFlavourProvider: ({ flavour }) => providers.get(flavour),
    open({ metadata }) {
      assert.deepEqual(metadata, rows.value[1]);
      state.opens++;
      return {
        workspace: state.source,
        dispose: () => {
          state.ends++;
        },
      };
    },
  };
  binding.workbench = dst.ui.bind;
  binding.bindSourcePermissions = held => {
    state.held = held;
    held.permission = async (workspace, action, id, mode) => {
      assert.equal(workspace, src.workspace);
      if (action === 'Doc_Copy') {
        assert.equal(mode, 'fresh');
        history.push(['copy', id]);
        return state.copy;
      }
      return true;
    };
    held.docPermission = async () => () => false;
  };
  binding.workspaceLifecycle = () => {
    const native = app.createWorkspaceLifecycleAdapter({
      workspaces,
      profiles: () =>
        rows.value.map(row => ({ ...row, name: names.get(row.id) })),
      servers: { servers$: servers },
      localCreation: () => true,
      mobile: false,
      available: () => true,
      canLeave: () => false,
      uncover: () => assert.fail('Cannot close a workspace'),
      jump: () => assert.fail('Cannot navigate'),
    });
    return {
      ...native,
      review: {
        async choose(question, candidates, current) {
          assert.equal(current, undefined);
          assert.equal(question.owner.id, dst.scoped.plugin.id);
          history.push(['choose', candidates.map(row => row.id)]);
          if (!state.chosen) return null;
          return candidates.find(row => row.id === src.ws.id) ?? null;
        },
      },
    };
  };
  const blob = await src.ctx.storage.blobs.put(
    new Blob(['نمونه'], { type: 'text/plain' })
  );
  const file = await src.ctx.docs.create(src.ws, {
    title: 'Source with file',
    blocks: [
      { flavour: 'affine:paragraph', text: 'Approved preview' },
      {
        flavour: 'affine:attachment',
        props: { sourceId: blob, name: 'example.txt' },
      },
    ],
  });
  src.visible.add(file);
  control.chosen = [src.a, file];
  const ask = (copy = false, more = {}) =>
    dst.scoped.scopedNotes.requestFromWorkspace({ copy, ...more });
  const extent = () => [...dst.workspace.docCollection.docs.keys()].sort();
  const original = extent();
  const unchanged = () => {
    assert.deepEqual(extent(), original);
    assert.equal(dst.files.size, 0);
    assert.equal(binding.workspace, dst.workspace);
    assert.equal(binding.activeDocId, dst.a);
  };
  return {
    ...dst,
    src,
    rows,
    history,
    state,
    names,
    blob,
    file,
    ask,
    extent,
    unchanged,
  };
}

test('cross-workspace selection accepts no caller IDs and never opens anything after dismissal', async t => {
  const s = await pair(t);
  await assert.rejects(s.ask(false, { workspaceId: s.src.ws.id }), invalid);
  await assert.rejects(s.ask(true, { destinationId: s.ws.id }), invalid);
  s.state.chosen = false;
  assert.equal(await s.ask(), null);
  assert.deepEqual(s.history, [['choose', [s.src.ws.id]]]);
  assert.equal(s.state.opens, 0);
  s.state.chosen = true;
  s.control.approve = () => false;
  assert.equal(await s.ask(), null);
  assert.equal(s.state.opens, 1);
  assert.equal(s.state.ends, 1);
  assert.equal(s.state.held.workspace, undefined);
  assert.equal(s.rows.observers.length, 0);
  s.unchanged();
});

test('read-only source is held separately from the active workspace and its permissions', async t => {
  const s = await pair(t);
  const notes = await s.ask();
  assert.equal(notes.workspaceId, s.src.ws.id);
  assert.equal(notes.destinationWorkspaceId, s.ws.id);
  assert.equal(notes.canRequestCopy, false);
  assert.equal(s.state.held.readOnly, true);
  assert.equal(s.state.held.workspace, s.src.workspace);
  assert.equal(notes.append, undefined);
  assert.equal(notes.requestExport, undefined);
  assert.equal(notes.requestPublication, undefined);
  assert.equal(notes.requestRole, undefined);
  assert.equal(s.reviews[0].workspace.id, s.src.ws.id);
  assert.equal(s.reviews[0].cross.destination.id, s.ws.id);
  assert.equal(s.reviews[0].cross.copy, false);
  assert.deepEqual(
    (await notes.list()).items.map(row => row.id).sort(),
    [s.src.a, s.file].sort()
  );
  assert.deepEqual(await notes.read(s.src.a), {
    workspaceId: s.src.ws.id,
    id: s.src.a,
    text: 'Approved line',
    title: 'Approved note',
    truncated: false,
  });
  await assert.rejects(notes.read(s.a), denied);
  await assert.rejects(notes.read(s.src.b), denied);
  await assert.rejects(notes.requestCopy(s.src.a), denied);
  assert.equal(s.changes.length, 0);
  await assert.rejects(
    s.scoped.scopedNotes.request({ scope: 'current', actions: ['read'] }),
    { code: 'busy' }
  );
  notes.dispose();
  notes.dispose();
  assert.equal(s.state.ends, 1);
  assert.equal(notes.signal.aborted, true);
  assert.equal(s.rows.observers.length, 0);
  await assert.rejects(notes.read(s.src.a));
  s.unchanged();
});

test('after one reviewed native copy the destination has a fresh note and verified bytes, with no source edits', async t => {
  const s = await pair(t);
  const notes = await s.ask(true);
  assert.equal(notes.canRequestCopy, true);
  assert.deepEqual(await notes.requestCopy(s.file), { status: 'cancelled' });
  s.unchanged();
  const review = s.changes[0];
  assert.equal(review.kind, 'copy-request');
  assert.equal(review.source.id, s.src.ws.id);
  assert.equal(review.destination.id, s.ws.id);
  assert.equal(review.original.id, s.file);
  assert.equal(review.created.label, 'Source with file');
  assert.equal(review.preview, 'Approved preview');
  assert.equal(review.files[0].name, 'example.txt');
  assert.equal(review.files[0].type, 'text/plain');
  assert.ok(review.bytes > review.files[0].size);
  s.control.confirm = () => true;
  const result = await notes.requestCopy(s.file);
  assert.equal(result.status, 'copied');
  assert.equal(result.workspaceId, s.ws.id);
  assert.equal(result.id, s.changes[1].created.id);
  assert.notEqual(result.id, s.file);
  assert.notEqual(result.id, review.created.id);
  assert.equal(result.files, 1);
  assert.deepEqual(s.files.get(s.blob).data, s.src.files.get(s.blob).data);
  const rows = await s.ctx.docs.readBlocks(s.ws, result.id);
  assert.ok(rows.some(row => row.text === 'Approved preview'));
  assert.ok(rows.some(row => row.flavour === 'affine:attachment'));
  assert.equal((await notes.read(s.file)).title, 'Source with file');
  await assert.rejects(notes.read(result.id), denied);
  assert.equal(s.binding.workspace, s.workspace);
  assert.equal(s.binding.activeDocId, s.a);
});

test('an external linked document cannot become a destination-local reference', async t => {
  const s = await pair(t);
  s.src
    .text(s.src.a)
    .get(s.src.first)
    .get('prop:text')
    .insert(0, ' ', {
      reference: { type: 'LinkedPage', pageId: s.src.b },
    });
  const notes = await s.ask(true);
  s.control.confirm = () => true;
  await assert.rejects(notes.requestCopy(s.src.a));
  assert.equal(s.changes.length, 0);
  s.unchanged();
});

test('cross-workspace grants, caller signal and source identity each revoke old access permanently', async t => {
  const s = await pair(t);
  const first = await s.ask();
  s.grant('workspaces.cross', false);
  assert.equal(first.signal.aborted, true);
  assert.equal(s.state.ends, 1);
  await assert.rejects(s.ask(), denied);
  s.grant('workspaces.cross', true);
  const stop = new AbortController();
  const second = await s.ask(false, { signal: stop.signal });
  stop.abort();
  assert.equal(second.signal.aborted, true);
  const third = await s.ask();
  const original = s.rows.value;
  s.rows.next(original.slice(0, 1));
  s.rows.next(original);
  assert.equal(third.signal.aborted, true);
  for (const old of [first, second, third]) await assert.rejects(old.list());
  assert.equal(s.state.ends, 3);
  assert.equal(s.rows.observers.length, 0);
  s.unchanged();
});

test('source mismatch refuses the retained workspace and releases its reference once', async t => {
  const s = await pair(t);
  s.state.source = s.workspace;
  await assert.rejects(s.ask());
  assert.equal(s.state.opens, 1);
  assert.equal(s.state.ends, 1);
  assert.equal(s.reviews.length, 0);
  s.unchanged();
});

test('source account changes revoke cloud access, and Doc_Copy is verified even for a writer', async t => {
  const s = await pair(t, true);
  const notes = await s.ask(true);
  s.state.copy = false;
  await assert.rejects(notes.requestCopy(s.file), denied);
  assert.ok(s.history.some(([kind, id]) => kind === 'copy' && id === s.file));
  assert.equal(s.changes.length, 0);
  s.src.server.account$.next({ id: 'other' });
  s.src.server.account$.next({ id: 'alice' });
  assert.equal(notes.signal.aborted, true);
  assert.equal(s.state.ends, 1);
  s.unchanged();
});

test('a late source revocation during final destination authorization cannot store any file', async t => {
  const s = await pair(t, true, true);
  const notes = await s.ask(true);
  const reached = Promise.withResolvers(),
    reply = Promise.withResolvers();
  let approved = false;
  s.control.confirm = () => {
    approved = true;
    return true;
  };
  s.binding.permission = async (ws, action, _id, mode) => {
    assert.equal(ws, s.workspace);
    if (approved && action === 'Workspace_CreateDoc') {
      assert.equal(mode, 'fresh');
      reached.resolve();
      return reply.promise;
    }
    return true;
  };
  const copying = notes.requestCopy(s.file);
  await Promise.race([reached.promise, copying]);
  s.src.topic('doc.grants.changed').next({ changed: true });
  reply.resolve(true);
  await assert.rejects(copying);
  assert.equal(s.changes.length, 1);
  s.unchanged();
});

test('an edit while the copy preview is open invalidates the exact reviewed source', async t => {
  const s = await pair(t);
  const notes = await s.ask(true);
  s.control.confirm = () => {
    s.src.text(s.src.a).get(s.src.first).get('prop:text').insert(0, 'Edited ');
    return true;
  };
  await assert.rejects(notes.requestCopy(s.src.a));
  assert.equal(s.changes.length, 1);
  s.unchanged();
});

test('native marks with source accounts, comment threads or missing attachment blocks never reach review', async t => {
  const s = await pair(t);
  const { src } = s;
  let child;
  await src.ctx.docs.edit(src.ws, src.a, doc => {
    child = doc.insertBlock(src.first, {
      flavour: 'affine:paragraph',
      text: 'nested',
    });
  });
  const record = src.text(src.a).get(child);
  const text = record.get('prop:text');
  const notes = await s.ask(true);
  for (const attributes of [
    { mention: { member: 'alice', notification: 'n1' } },
    { 'comment-private': true },
    { 'comment-resolved': false },
    {
      footnote: {
        label: '1',
        reference: {
          type: 'attachment',
          blobId: s.blob,
          fileName: 'example.txt',
        },
      },
    },
  ]) {
    text.insert(0, ' ', attributes);
    await assert.rejects(notes.requestCopy(src.a), { code: 'unavailable' });
    text.delete(0, 1);
  }
  record.set('prop:comments', { private: true });
  await assert.rejects(notes.requestCopy(src.a), { code: 'unavailable' });
  assert.equal(s.changes.length, 0);
  s.unchanged();
});

test('native attribution never binds to a different account in the destination', async t => {
  const s = await pair(t);
  const block = s.src.text(s.src.a).get(s.src.first);
  block.set('prop:meta:createdBy', 'source-author');
  block.set('prop:meta:updatedBy', 'source-editor');
  const notes = await s.ask(true);
  s.control.confirm = () => true;
  const result = await notes.requestCopy(s.src.a);
  assert.equal(result.status, 'copied');
  const rows = await s.ctx.docs.readBlocks(s.ws, result.id);
  const line = rows.find(row => row.text === 'Approved line');
  const copy = s.text(result.id).get(line.id);
  assert.notEqual(copy.get('prop:meta:createdBy'), 'source-author');
  assert.notEqual(copy.get('prop:meta:updatedBy'), 'source-editor');
  assert.equal(block.get('prop:meta:createdBy'), 'source-author');
  assert.equal(block.get('prop:meta:updatedBy'), 'source-editor');
  assert.ok(s.changes[0].blocks >= 3);
  assert.equal(s.changes[0].records, true);
});

test('editing the source after publication cannot cancel an already committed save', async t => {
  const s = await pair(t);
  const notes = await s.ask(true);
  s.control.confirm = () => true;
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const services = s.binding.documents(s.workspace);
  const save = services.saved;
  services.saved = async (...args) => {
    started.resolve();
    await release.promise;
    return save(...args);
  };
  const copying = notes.requestCopy(s.src.a);
  await Promise.race([started.promise, copying]);
  const created = s.changes[0].created.id;
  assert.ok(s.extent().includes(created));
  s.src
    .text(s.src.a)
    .get(s.src.first)
    .get('prop:text')
    .insert(0, 'Edited later ');
  release.resolve();
  const result = await copying;
  assert.equal(result.status, 'copied');
  assert.equal(result.id, created);
  assert.ok(
    (await s.ctx.docs.readBlocks(s.ws, created)).some(
      row => row.text === 'Approved line'
    )
  );
});

test('a source quota notice during a destination blob check requires fresh copy authorization before storage', async t => {
  const s = await pair(t, true, true);
  const notes = await s.ask(true);
  s.control.confirm = () => true;
  const files = s.workspace.engine.blob;
  const get = files.get;
  const set = files.set;
  const checked = () =>
    s.history.filter(([kind, id]) => kind === 'copy' && id === s.file).length;
  let before,
    stored = 0;
  files.get = async key => {
    if (key === s.blob) {
      before = checked();
      s.src
        .topic('workspace.access.changed')
        .next({ changed: true, reason: 'quota-state-changed' });
    }
    return get(key);
  };
  files.set = async file => {
    assert.ok(checked() > before);
    stored++;
    return set(file);
  };
  const result = await notes.requestCopy(s.file);
  assert.equal(result.status, 'copied');
  assert.equal(stored, 1);
  assert.ok(before > 0);
});

test('a later source response cannot bless an obsolete destination check', async t => {
  const s = await pair(t, true, true);
  const notes = await s.ask(true);
  let approved = false,
    notices = 0,
    creates = 0;
  s.control.confirm = () => {
    approved = true;
    return true;
  };
  const source = s.state.held.permission;
  s.binding.permission = async (_workspace, action) => {
    if (approved && action === 'Workspace_CreateDoc') creates++;
    return true;
  };
  s.state.held.permission = async (...args) => {
    if (approved && !notices) {
      await setImmediate();
      notices++;
      s.topic('workspace.access.changed').next({
        changed: true,
        reason: 'quota-state-changed',
      });
    }
    return source(...args);
  };
  const copied = await notes.requestCopy(s.src.a);
  assert.equal(copied.status, 'copied');
  assert.equal(notices, 1);
  assert.ok(creates >= 3);
  assert.equal(s.changes.length, 1);
});
