import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';

test('document readiness waits for both distinct subscription acknowledgements and fires exactly once', async t => {
  const { host, workspace, topic } = await collaboration(t);
  const { access } = host.binding.organisation(workspace);
  const calls = [];
  const stop = access.watchDocumentAccess(
    'doc',
    () => calls.push('data'),
    () => calls.push('end'),
    () => calls.push('offline'),
    false,
    () => calls.push('ready')
  );
  const grants = topic('doc.grants.changed');
  const share = topic('doc.share-state.changed');
  const ready = { type: 'ready' };
  assert(!topic('workspace.access.changed').observed);
  grants.next(ready);
  grants.next(ready);
  share.next({ type: 'updated' });
  assert.deepEqual(calls, ['data']);
  share.next(ready);
  grants.next(ready);
  share.next(ready);
  grants.next({});
  assert.deepEqual(calls, ['data', 'ready', 'data']);
  share.complete();
  assert.deepEqual(calls, ['data', 'ready', 'data', 'offline']);
  stop();
  assert(!grants.observed && !share.observed);
});

test('a document subscription ending before readiness cannot be revived by the remaining topic', async t => {
  const { host, workspace, topic } = await collaboration(t);
  const { access } = host.binding.organisation(workspace);
  const calls = [];
  const stop = access.watchDocumentAccess(
    'doc',
    () => calls.push('data'),
    () => calls.push('end'),
    undefined,
    false,
    () => calls.push('ready')
  );
  topic('doc.share-state.changed').next({ type: 'ready' });
  topic('doc.share-state.changed').complete();
  topic('doc.grants.changed').next({ type: 'ready' });
  assert.deepEqual(calls, ['end']);
  stop();
});
