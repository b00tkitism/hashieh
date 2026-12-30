import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const newer = 'org.example.newer';

// Pretend that a later release also supports an additive contract.
async function host(supportedSdkVersions, features = []) {
  const { Host } = await loadModule(
    '../src/host.ts',
    {},
    {
      './sdk-version': {
        sdkVersion: supportedSdkVersions.at(-1),
        supportedSdkVersions,
        features: new Set(features),
      },
    }
  );
  return new Host({
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage: memory(),
  });
}

test('a host keeps loading plugins built for each SDK version it lists', async () => {
  const runtime = await host(['1.0.0', '1.1.0'], ['docs.example']);
  await runtime.load([
    fixture(id, {}, { activate: ctx => ctx }),
    fixture(newer, { sdkVersion: '1.1.0' }, { activate: ctx => ctx }),
  ]);
  await runtime.start();
  const old = await runtime.activate(id);
  const next = await runtime.activate(newer);
  // Each plugin sees the contract it was built and typed against.
  assert.equal(old.env.sdkVersion, '1.0.0');
  assert.equal(next.env.sdkVersion, '1.1.0');
  // Features describe the running host, not the declared version.
  for (const { env } of [old, next]) {
    assert.equal(env.supports('docs.example'), true);
    assert.equal(env.supports('docs.unknown'), false);
    assert(Object.isFrozen(env));
  }
});

test('versions remain exact: ranges and unlisted versions never load', async () => {
  for (const sdkVersion of ['^1.0.0', '1.x', '1', '1.0', 'v1.0.0', '*']) {
    const runtime = await host(['1.0.0', '1.1.0']);
    await runtime.load([fixture(id, { sdkVersion })]);
    assert.equal(runtime.entries.size, 0, sdkVersion);
    assert.equal(runtime.errors.length, 1, sdkVersion);
  }
  for (const sdkVersion of ['0.9.0', '1.0.1', '1.2.0', '2.0.0', '1.1.0-beta']) {
    const runtime = await host(['1.0.0', '1.1.0']);
    await runtime.load([fixture(id, { sdkVersion })]);
    const entry = runtime.entries.get(id);
    assert.notEqual(entry.status, 'configured', sdkVersion);
    await runtime.start();
    await assert.rejects(runtime.activate(id), /unavailable/);
    assert.equal(
      entry.reason,
      `Requires SDK ${sdkVersion}; host provides 1.0.0, 1.1.0`
    );
  }
});

test('the current host supports the first contract and the permissions contract', async () => {
  const contract = await loadModule('../src/sdk-version.ts');
  assert.deepEqual(contract.supportedSdkVersions, ['1.0.0', '1.1.0']);
  assert.equal(contract.sdkVersion, '1.1.0');
  assert.equal(contract.features.has('workspace-roles'), true);
  assert.equal(contract.features.has('public-links'), true);
  assert.equal(contract.features.has('document-grants'), true);
  assert.equal(contract.features.has('invitation-links'), true);
  assert.equal(contract.features.has('membership-admin'), true);
  assert.equal(contract.features.has('page-history'), true);
  assert.equal(contract.features.has('people-picker'), true);
  assert.equal(contract.features.has('comment-details'), true);
  assert.equal(contract.features.has('editing-contexts'), true);
  assert.equal(contract.features.has('native-block-extras'), true);
  assert.equal(contract.features.has('editor-lifecycle'), true);
  assert.equal(contract.features.has('database-filters'), true);
  assert.equal(contract.features.has('database-changes'), true);
  assert.equal(contract.features.has('database-cells'), true);
  assert.equal(contract.features.has('saved-database-views'), true);
  assert.equal(contract.features.has('database-sorting'), true);
  assert.equal(contract.features.has('workbench-navigation'), true);
  assert.equal(contract.features.has('workbench-layout'), true);
  assert.equal(contract.features.has('sidebar-tree'), true);
  assert.equal(contract.features.has('document-header'), true);
  assert.equal(contract.features.has('all-docs'), true);
  assert.equal(contract.features.has('native-commands'), true);
  assert.equal(contract.features.has('mobile-actions'), true);
  assert.equal(contract.features.has('native-previews'), true);
  assert.equal(contract.features.has('context-menus'), true);
  assert.equal(contract.features.has('capability-compatibility'), true);
  assert.equal(contract.features.has('scoped-notes'), true);
  assert.equal(contract.features.has('cross-workspace-notes'), true);
  assert.equal(contract.features.has('isolated-execution'), true);
  assert.equal(contract.features.has('structured-records'), true);
  assert.equal(contract.features.has('record-query'), true);
  assert.equal(contract.features.has('record-transactions'), true);
  assert.equal(contract.features.has('record-history'), true);
  assert.equal(contract.features.has('record-submissions'), true);
  assert.equal(contract.features.has('record-jobs'), true);
  assert.equal(contract.features.has('record-connections'), true);
  assert.equal(contract.features.has('record-notifications'), true);
  assert.equal(contract.features.has('record-delivery'), true);
  assert.equal(contract.features.has('record-approvals'), true);
  assert.equal(contract.features.has('record-relationships'), true);
  assert.equal(contract.features.has('record-sync'), true);
  assert.equal(contract.features.has('record-removal'), true);
  assert.equal(contract.features.has('record-drafts'), true);
  assert.equal(contract.features.has('record-hierarchy'), true);
  assert.equal(contract.features.has('record-subscriptions'), true);
  assert.equal(contract.features.has('record-views'), true);
  assert.equal(contract.features.has('record-rules'), true);
  assert.equal(contract.features.has('record-references'), true);
  assert.equal(contract.features.has('record-access'), true);
  assert.equal(contract.features.has('record-mixed-transactions'), true);
  assert.equal(contract.features.has('record-adapters'), true);
  assert.equal(contract.features.has('record-reconciliation'), true);
  assert.equal(contract.features.has('persistent-submissions'), true);
  assert.equal(contract.features.has('record-runtime-checks'), true);
  assert.equal(contract.features.has('record-transitions'), true);
  assert.equal(contract.features.has('record-guards'), true);
  assert.equal(contract.features.has('record-quotas'), true);
  assert.equal(contract.features.has('record-offline'), true);
  assert.equal(contract.features.has('record-recipients'), true);
  assert.equal(contract.features.has('record-push'), true);
  assert.equal(contract.features.has('record-counters'), true);
  assert.equal(contract.features.has('record-triggers'), true);
  assert.equal(contract.features.has('record-conditions'), true);
  assert.equal(contract.features.has('record-recurrence'), true);
  assert.equal(contract.features.has('record-batches'), true);
  assert.equal(contract.features.has('record-expressions'), true);
  assert.equal(contract.features.has('record-paths'), true);
  assert.equal(contract.features.has('record-groups'), true);
  assert.equal(contract.features.has('record-as-of'), true);
  assert.equal(contract.features.has('record-scopes'), true);
  assert.equal(contract.features.has('record-inheritance'), true);
  assert.equal(contract.features.has('record-delegates'), true);
  assert.equal(contract.features.has('record-choices'), true);
  assert.equal(contract.features.has('record-expanded-guards'), true);
  assert.equal(contract.features.has('record-job-chains'), true);
  assert.equal(contract.features.has('record-retention'), true);
  assert.equal(contract.features.has('record-scope-limits'), true);
  assert.equal(contract.features.has('record-persistent-cache'), true);
  assert.equal(contract.features.has('record-counter-visibility'), true);
  assert.equal(contract.features.has('record-capacity'), true);
  assert.equal(contract.features.has('record-selective-authorization'), true);
  assert.equal(contract.features.has('record-schedule-capacity'), true);
  assert.equal(contract.features.has('record-native-push'), true);
  assert.equal(contract.features.has('record-file-limits'), true);
  assert.equal(contract.features.has('workspace-extension-policy'), true);
  assert.equal(contract.features.has('record-bulk'), true);
  assert.equal(contract.features.has('record-archives'), true);
  assert.equal(contract.features.has('storage-archives'), true);
  assert.equal(contract.features.has('record-migrations'), true);
  assert.equal(contract.features.has('runtime-diagnostics'), true);
  assert.equal(contract.features.has('ai-controls'), true);
  assert.equal(contract.features.has('shared-controls'), true);
  assert.equal(contract.features.has('persistent-anchors'), true);
  assert.equal(contract.features.has('typed-properties'), true);
  assert.equal(contract.features.has('ai-conversations'), true);
  assert.equal(contract.features.has('ai-interface'), true);
  assert.equal(contract.features.has('directories'), true);
  assert.equal(contract.features.has('native-actions'), true);
  assert.equal(contract.features.has('integrations'), true);
  assert.equal(contract.features.has('system-shortcuts'), true);
  assert.equal(contract.features.has('calendar'), true);
  assert.equal(contract.features.has('desktop-backups'), true);
  assert.equal(contract.features.has('sync-diagnostics'), true);
  assert.equal(contract.features.has('workspace-profile'), true);
  assert.equal(contract.features.has('workspace-limits'), true);
  assert.equal(contract.features.has('workspace-lifecycle'), true);
  assert.equal(contract.features.has('accessibility'), true);
  assert.equal(contract.features.has('settings-pages'), true);
  assert.equal(contract.features.has('database-grouping'), true);
  assert.equal(contract.features.has('database-layout'), true);
  assert.equal(contract.features.has('database-interaction'), true);
  assert.equal(contract.features.has('database-discovery'), true);
  assert.equal(contract.features.has('database-actions'), true);
  assert.equal(contract.features.has('native-block-actions'), true);
  assert.equal(contract.features.has('native-canvas-elements'), true);
  assert.equal(contract.features.has('canvas-actions'), true);
  assert.equal(contract.features.has('pdf-interaction'), true);
  assert.equal(contract.features.has('attachment-actions'), true);
  assert.equal(contract.features.has('clipboard-transfer'), true);
  assert.equal(contract.features.has('native-transfer'), true);
  assert.equal(contract.features.has('editor-suggestions'), true);
  assert.equal(contract.features.has('inline-objects'), true);
  assert.equal(contract.features.has('mention-update'), true);
  assert.equal(contract.features.has('rich-formatting'), true);
  assert.equal(contract.features.has('rich-tables'), true);
  assert.equal(contract.features.has('native-blocks'), true);
  assert.equal(contract.features.has('native-embeds'), true);
  assert.equal(contract.features.has('global-search'), true);
  assert.equal(contract.features.has('combined-search'), true);
  assert.equal(contract.features.has('editor-preferences'), true);
  assert.equal(contract.features.has('template-defaults'), true);
  assert.equal(contract.features.has('ordered-favorites'), true);
  assert.equal(contract.features.has('property-layout'), true);
  assert.equal(contract.features.has('collection-rules'), true);
  assert.equal(contract.features.has('document-outline'), true);
  assert.equal(contract.features.has('note-appearance'), true);
  assert.equal(contract.features.has('template-application'), true);
  assert.equal(contract.features.has('document-catalog'), true);
  assert.equal(contract.features.has('folder-links'), true);
  assert.equal(contract.features.has('notification-inbox'), true);
  assert.equal(contract.features.has('native-mentions'), true);
  assert.equal(contract.features.has('permanent-deletion'), true);
  assert.equal(contract.features.has('service-contracts'), true);
  assert.equal(contract.features.has('record-references-live'), true);
  assert.equal(contract.features.has('view-routes'), true);
  assert.equal(contract.features.has('record-archive-resume'), true);
  assert.equal(contract.features.has('record-custom-fields'), true);
  assert.equal(contract.features.has('file-viewer-selection'), true);
  assert.equal(contract.features.has('record-job-summary'), true);
  assert.equal(contract.features.has('preference-edits'), true);
  assert.equal(contract.features.has('errors'), true);
});
