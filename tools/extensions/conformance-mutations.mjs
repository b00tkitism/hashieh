// Inputs are overlaid in memory. An unrelated exception never counts as detection.
import assert from 'node:assert/strict';

export async function mutations(read, check) {
  const cases = [
    [
      'public A01',
      'sdk/packages/api/types/inbox.d.ts',
      'export interface Inbox {',
      'interface RemovedInbox {',
    ],
    [
      'validator records.read',
      'sdk/packages/cli/manifest.mjs',
      '"records.read",',
      '"records.read.changed",',
    ],
    [
      'advertisement desktop-backups/web',
      'host/src/feature-compatibility.ts',
      "['desktop-backups', ['desktop']]",
      "['desktop-backups', ['desktop', 'web']]",
    ],
    [
      'denial J02',
      'host/test/record-revocation.test.mjs',
      'await assert.rejects(api.query(ws, key.type, {}), denied);',
      '// await assert.rejects(api.query(ws, key.type, {}), denied);',
    ],
  ];
  const missed = [];
  for (const [label, path, original, replacement] of cases) {
    const source = read(path);
    assert(source.includes(original), 'Missing mutation anchor ' + path);
    const changed = source.replace(original, replacement);
    await assert
      .rejects(
        () => check(file => (file === path ? changed : read(file))),
        error => error.message.includes(label),
        'Undetected drift in ' + label
      )
      .catch(error => {
        missed.push(error.message);
      });
  }
  assert(!missed.length, missed.join('\n'));
  console.log('Rejected all four independent conformance mutations.');
}
