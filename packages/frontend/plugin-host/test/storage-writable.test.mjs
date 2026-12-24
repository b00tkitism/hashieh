import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openWorkspace } from './documents-fixture.mjs';
import { id } from './host-fixture.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
const scopes = ['device', 'user', 'workspace'];

const open = async (t, manifest) => {
  const space = await openWorkspace(t, { manifest });
  const seen = Object.fromEntries(scopes.map(scope => [scope, []]));
  const stops = scopes.map(scope =>
    space.ctx.storage[scope].onDidChangeWritable(writable =>
      seen[scope].push(writable)
    )
  );
  return { ...space, seen, stops };
};

test('workspace storage says when a member is demoted and promoted', async t => {
  const { host, ctx, seen } = await open(t, {
    capabilities: ['storage', 'workspace.write'],
  });
  const { binding } = host;
  assert.equal(ctx.storage.workspace.canWrite, true);
  binding.canWriteWorkspace = false;
  binding.accessChanged.emit();
  binding.accessChanged.emit();
  await tick();
  assert.deepEqual(seen.workspace, [false]);
  assert.equal(ctx.storage.workspace.canWrite, false);
  binding.canWriteWorkspace = true;
  binding.accessChanged.emit();
  await tick();
  assert.deepEqual(seen.workspace, [false, true]);
  // Its own values are the user's, whatever the role.
  assert.deepEqual(seen.device, []);
  assert.deepEqual(seen.user, []);
});

test('storage says when the user allows writing, and when the workspace closes', async t => {
  const { host, ctx, seen, stops, workspace } = await open(t, {
    capabilities: ['storage'],
    optionalCapabilities: ['workspace.write'],
  });
  assert.equal(ctx.storage.workspace.canWrite, false);
  const entry = host.entries.get(id);
  host.grants.set(entry, ['workspace.write'], true);
  await tick();
  assert.deepEqual(seen.workspace, [true]);
  host.grants.set(entry, ['workspace.write'], false);
  await tick();
  assert.deepEqual(seen.workspace, [true, false]);
  host.grants.set(entry, ['workspace.write'], true);
  await tick();
  host.binding.set();
  await tick();
  assert.deepEqual(seen.workspace, [true, false, true, false]);
  assert.deepEqual(seen.device, []);
  stops.forEach(stop => stop.dispose());
  host.binding.set(workspace);
  await tick();
  assert.deepEqual(seen.workspace, [true, false, true, false]);
});

test('a plugin that stops hears nothing more', async t => {
  const { host, seen } = await open(t, {
    capabilities: ['storage', 'workspace.write'],
  });
  await host.enable(id, false);
  host.binding.canWriteWorkspace = false;
  host.binding.accessChanged.emit();
  await tick();
  assert.deepEqual(seen.workspace, []);
});
