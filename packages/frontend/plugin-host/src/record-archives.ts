import type { Endpoint } from '@affine/realtime/record-edges';
import { recordDefinitions, type RecordType } from '@affine/realtime/records';
import { z } from 'zod';

import type { AccessContext } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { platformFiles } from './files';
import { invoke } from './lifetime';
import { read, transact } from './local-database';
import type { Options } from './plugin';
import { inspectArchive, newArchive } from './record-archives-format';
import { importSession } from './record-archives-import';
import { mapping, prepareRows } from './record-archives-map';
import { planRestore, restoreOptions } from './record-archives-resume';
import { verifyRestoreRules } from './record-archives-rules';
import type { recordBulk } from './record-bulk';
import type { BulkRun } from './record-bulk-data';
import { type BulkScope, openBulkScope } from './record-bulk-scope';
import { withArchiveTargets } from './record-edge-targets';
import type { recordFiles } from './record-files';
import type { createRecordQuery } from './record-query';
import type { recordRelationships } from './record-relationships';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';
import { digest } from './resource';
import type { WorkspaceInfo } from './workspace';

type ExportPage = ReturnType<typeof createRecordQuery>['exportPage'];
type Progress = {
  stage: 'export' | 'verify';
  type?: string;
  completed: number;
  total: number;
};

const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    onProgress: z
      .custom<(progress: Progress) => void>(fn => typeof fn === 'function')
      .optional(),
  })
  .strict();
const importOptions = options.extend({
  restore: restoreOptions.optional(),
  duplicates: z.enum(['reject', 'skip', 'merge']).optional(),
  fields: z.array(mapping).max(1024).optional(),
});
const stale = () =>
  new PluginError('stale', 'Repeat the archive operation with current records');

type Relationships = ReturnType<typeof recordRelationships>;
async function sourceStamp(scope: BulkScope) {
  const { workspace, core } = scope.session;
  const origin = core.local ? 'local' : core.access.serverOrigin();
  if (!origin) throw stale();
  return digest(
    new TextEncoder().encode(JSON.stringify([origin, workspace.id]))
  );
}

async function collect(
  access: AccessContext,
  scope: BulkScope,
  types: RecordType[],
  page: ExportPage,
  files: ReturnType<typeof recordFiles>,
  relationships: Relationships,
  notify: (progress: Progress) => void
) {
  const { signal, workspace } = scope.session;
  const ws = { id: workspace.id };
  const { id, version } = access.entry.manifest;
  const archive = newArchive(id, version, types, signal);
  const snapshots = new Map<string, string>();
  async function checkTypes() {
    if (!scope.session.core.local) return;
    if (typeof indexedDB === 'undefined')
      throw new PluginError('unavailable', 'Local records need device storage');
    scope.check();
    const keys = recordRange('schema', workspace.id, id);
    const result = await transact(recordDatabase, 'readonly', async store => {
      await assertLocalWorkspace(store, workspace.id);
      return read(store.getAllKeys(keys, 33));
    });
    scope.check();
    const stored = result?.value;
    if (
      !stored ||
      stored.length !== types.length ||
      stored.some(
        key => !Array.isArray(key) || !types.some(spec => spec.type === key[3])
      )
    )
      throw new PluginError(
        'version',
        'Use a build that supports all stored record types'
      );
  }
  await checkTypes();
  for (const spec of types) {
    const { type } = spec;
    let after: string | undefined,
      completed = 0;
    do {
      scope.check();
      const snapshot = snapshots.get(type);
      const result = await page(
        ws,
        type,
        { first: 50, after, snapshot },
        { signal }
      );
      scope.check();
      if (snapshot && result.snapshot !== snapshot) throw stale();
      snapshots.set(type, result.snapshot);
      if (result.items.length) await archive.rows(spec, result.items);
      for (const item of result.items) {
        for (const field of spec.fields) {
          const file = item.values[field.key];
          if (field.kind !== 'attachment' || typeof file !== 'string') continue;
          const ref = { type, id: item.id, field: field.key, file };
          const blob = await files.exportFile(ws, ref, { signal });
          scope.check();
          await archive.file(ref, blob);
        }
      }
      completed += result.items.length;
      after = result.next;
      if (!after && completed !== result.total) throw stale();
      notify({ stage: 'export', type, completed, total: result.total });
    } while (after);
  }
  const targets: Endpoint[] = [];
  const edges = new Map<string, string>();
  for (const spec of types) {
    if (!spec.relationships) continue;
    scope.check();
    const rows = await relationships.exportEdges(ws, spec.type, { signal });
    edges.set(spec.type, JSON.stringify(rows));
    if (!rows.length) continue;
    if (rows.some(row => row.missing.length)) throw stale();
    const native = rows.some(
      row => row.from.kind !== 'record' || row.to.kind !== 'record'
    );
    if (native) for (const row of rows) targets.push(row.from, row.to);
    await archive.relationships(
      spec,
      rows.map(({ key, from, to }) => ({ key, from, to })),
      native ? await sourceStamp(scope) : undefined
    );
  }
  const result = await archive.finish();
  async function recheck() {
    scope.check();
    await checkTypes();
    // A changing type, newly hidden field or changed policy invalidates
    // every page. Never present a shortened archive as a complete one.
    const all = [...snapshots];
    for (let i = 0; i < all.length; i += 4) {
      await Promise.all(
        all.slice(i, i + 4).map(async ([type, snapshot]) => {
          const current = await page(
            ws,
            type,
            { snapshot, first: 1 },
            { signal }
          );
          if (current.snapshot !== snapshot) throw stale();
        })
      );
      scope.check();
    }
    for (const [type, earlier] of edges) {
      const current = await relationships.exportEdges(ws, type, { signal });
      if (JSON.stringify(current) !== earlier) throw stale();
      scope.check();
    }
  }
  return { ...result, recheck, targets };
}

export function recordArchives(
  data: DataContext,
  access: AccessContext,
  page: ExportPage,
  files: ReturnType<typeof recordFiles>,
  query: ReturnType<typeof createRecordQuery>['query'],
  bulk: ReturnType<typeof recordBulk>,
  definition: (type: string) => RecordType,
  run: BulkRun,
  relationships: Relationships,
  confirm?: ConfirmChange,
  nativeSave?: Options['nativeSave']
) {
  const picker = platformFiles(data.lifetime, nativeSave).files;
  let active = false;
  function start(
    ws: WorkspaceInfo,
    action: 'export' | 'import',
    input: z.infer<typeof options>
  ) {
    if (active)
      throw new PluginError('busy', 'Finish the current archive first');
    input.signal?.throwIfAborted();
    const defined = parse(
      recordDefinitions,
      Array.from(data.contributions?.recordTypes.keys() ?? [], definition)
    );
    // A package can declare both local and server-only schemas. Local
    // preparation deliberately never creates a scoped store. Still check
    // every actual store below, including anything left by an older release.
    const binding = access.reviewedSource ?? access.host.binding;
    const local = binding.organisation?.(binding.require(ws))?.local;
    const selection = recordDefinitions.safeParse(
      local ? defined.filter(spec => !spec.scope) : defined
    );
    if (!selection.success)
      throw new PluginError(
        'unavailable',
        'This archive needs a connected workspace'
      );
    const types = selection.data;
    const hasFiles = types.some(spec =>
      spec.fields.some(field => field.kind === 'attachment')
    );
    const scope = openBulkScope(
      access,
      ws,
      () => {
        active = false;
      },
      {
        action,
        files: hasFiles,
        native: types.some(spec =>
          spec.relationships?.some(
            item => item.from !== 'record' || item.to !== 'record'
          )
        ),
      }
    );
    if (scope.session.core.local !== local) {
      scope.close();
      throw stale();
    }
    active = true;
    const detach = scope.cancelWith(input.signal);
    const stop = () => {
      detach();
      scope.close();
    };
    const notify = (progress: Progress) => {
      scope.check();
      if (input.onProgress)
        invoke(() => input.onProgress?.(progress), 'Archive progress failed');
      scope.check();
    };
    return { scope, types, notify, stop };
  }
  return {
    async previewImport(
      ws: WorkspaceInfo,
      raw: z.input<typeof importOptions> = {}
    ) {
      const input = parse(importOptions, raw);
      if (input.restore && input.duplicates && input.duplicates !== 'reject')
        throw new PluginError(
          'invalid',
          'Resumable restore cannot merge or skip records'
        );
      const { scope, types, notify, stop: close } = start(ws, 'import', input);
      const guards: (() => void)[] = [];
      const stop = () => {
        for (const detach of guards) detach();
        close();
      };
      const { signal } = scope.session;
      let retained = false;
      try {
        scope.check();
        // Call the chooser before the first await so it retains the gesture.
        const [blob] = await picker.pick({
          accept: ['.affine-records'],
          signal,
        });
        if (!blob) return 'cancelled' as const;
        await scope.watch();
        const archive = await inspectArchive(
          blob,
          data.id,
          signal,
          (completed, total) => notify({ stage: 'verify', completed, total })
        );
        if (archive.source && archive.source !== (await sourceStamp(scope)))
          throw new PluginError(
            'invalid',
            'Restore links to native notes in the original workspace'
          );
        if (input.restore) {
          // A recovery preview may compare existing bytes and links much
          // later. Hold the original grants from verification through close.
          const pin = (
            name: 'records.files.read' | 'records.share' | 'notes.read'
          ) => {
            access.check(name);
            guards.push(
              scope.cancelWith(access.host.grants.signal(access.entry, name))
            );
          };
          if (archive.files.size) pin('records.files.read');
          if (archive.relationships.length) pin('records.share');
          if (archive.source) pin('notes.read');
        }
        const plan = input.restore
          ? await planRestore(archive, input.restore, {
              stamp: await sourceStamp(scope),
              account: scope.session.account?.id,
              version: access.entry.manifest.version,
              release: access.entry.source.approval,
              types,
              fields: input.fields ?? [],
            })
          : undefined;
        const summary = {
          ...(archive.relationships.length
            ? { relationships: archive.relationships.length }
            : {}),
          types: archive.index.types.map(t => t.type),
          records: archive.records.length,
          files: archive.files.size,
          bytes: blob.size,
        };
        const {
          ordered: rows,
          restricted,
          referenceUpdates,
        } = await prepareRows(archive, types, input.fields ?? [], signal);
        scope.check();
        const destination = { id: scope.session.workspace.id };
        // An unprepared type and an absent record must never look alike.
        for (const type of summary.types) {
          try {
            await query(destination, type, { first: 1 }, { signal });
          } catch (error) {
            if (error instanceof PluginError && error.code === 'not_found')
              throw new PluginError(
                'version',
                'Prepare the matching record types first'
              );
            throw error;
          }
        }
        await verifyRestoreRules(
          scope,
          definition,
          run,
          rows,
          restricted,
          input.duplicates ?? 'reject'
        );
        scope.check();
        const session = await importSession(
          {
            access,
            scope,
            definition,
            run,
            bulk,
            files,
            restore: relationships.restore,
            list: relationships.api.list,
            plan,
            confirm,
            duplicates: input.duplicates ?? 'reject',
            stop,
          },
          rows,
          archive.relationships
        );
        scope.check();
        retained = true;
        return {
          summary,
          referenceUpdates,
          formatVersion: archive.index.version,
          extensionVersion: archive.index.extensionVersion,
          ...session,
        };
      } finally {
        if (!retained) stop();
      }
    },
    async exportArchive(ws: WorkspaceInfo, raw: z.input<typeof options> = {}) {
      const { scope, types, notify, stop } = start(
        ws,
        'export',
        parse(options, raw)
      );
      const { session } = scope;
      try {
        await scope.watch();
        const {
          blob,
          records,
          files: count,
          relationships: links,
          recheck,
          targets,
          warnings,
        } = await collect(
          access,
          scope,
          types,
          page,
          files,
          relationships,
          notify
        );
        const names = types.map(spec => spec.type);
        const status = await withArchiveTargets(
          access,
          scope,
          targets,
          async guard => {
            await recheck();
            guard.check();
            return confirmedChange(access, session, confirm, async () => ({
              proposal: {
                kind: 'record-archive',
                ...(links ? { relationships: links } : {}),
                warnings,
                types: names,
                records,
                files: count,
                bytes: blob.size,
              },
              authorize: async () => {
                await recheck();
                await guard.authorize();
              },
              commit: async () => {
                guard.check();
                return picker.save(data.id + '.affine-records', blob, {
                  signal: session.signal,
                });
              },
            }));
          }
        );
        scope.check();
        return {
          status,
          ...(links ? { relationships: links } : {}),
          records,
          files: count,
          bytes: blob.size,
          types: [...names],
          warnings,
        };
      } finally {
        stop();
      }
    },
  };
}
