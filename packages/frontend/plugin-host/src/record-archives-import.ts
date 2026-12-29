import type {
  RecordData,
  RecordType,
  RecordValues,
} from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied, unavailable } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import {
  type ArchivedFile,
  type ArchivedRelationship,
  invalidArchive,
} from './record-archives-format';
import type { ImportRow } from './record-archives-map';
import type { recordBulk } from './record-bulk';
import {
  type BulkItem,
  type BulkRun,
  bulkSource,
  resultOf,
} from './record-bulk-data';
import type { BulkScope } from './record-bulk-scope';
import type { recordFiles } from './record-files';
import type { recordRelationships } from './record-relationships';
import { digest } from './resource';

type Bulk = ReturnType<typeof recordBulk>;
type AttachmentAPI = ReturnType<typeof recordFiles>;
type Change = { type: string; id: string; values: RecordValues } & (
  | { action: 'create' }
  | { action: 'update'; version: string }
);
type Options = { signal?: AbortSignal };
type Context = {
  access: AccessContext;
  scope: BulkScope;
  files: AttachmentAPI;
  definition: (type: string) => RecordType;
  run: BulkRun;
  bulk: Bulk;
  restore: ReturnType<typeof recordRelationships>['restore'];
  confirm?: ConfirmChange;
  duplicates: 'reject' | 'skip' | 'merge';
  stop: () => void;
};
type Item = { change: Change; uploads: ArchivedFile[] };
type Page = {
  actions: Item[];
  skipped: { id: string; type: string }[];
  items: BulkItem[];
};
const stale = () =>
  new PluginError('stale', 'Review an up-to-date import page');
const conflict = () =>
  new PluginError('conflict', 'Choose how to handle duplicate record IDs');
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const pageOptions = options.extend({
  offset: z.number().int().min(0).optional(),
  first: z.number().int().min(1).max(16).optional(),
});

async function existing(
  ctx: Context,
  row: ImportRow,
  ensure: (prefix: string) => void,
  signal: AbortSignal,
  created: Set<string>
) {
  const { scope, definition, run, files } = ctx;
  const ws = { id: scope.session.workspace.id };
  const { type, id, values } = row;
  let before: RecordData | undefined;
  try {
    const reply = await run(
      ws,
      definition(type),
      { action: 'get', id },
      { signal },
      undefined,
      ensure
    );
    if (reply.status !== 'ok') throw unavailable();
    before = reply.record;
  } catch (error) {
    if (!(error instanceof PluginError && error.code === 'not_found'))
      throw error;
  }
  if (row.deferred && !before) throw stale();
  const completing = row.deferred && created.has(type + '/' + id);
  if (before && !completing && ctx.duplicates === 'reject') throw conflict();
  if (
    before &&
    ((!completing && ctx.duplicates === 'skip') || !Object.keys(values).length)
  )
    return;
  const uploads: ArchivedFile[] = [];
  for (const file of row.files) {
    if (before?.values[file.field] !== file.file) {
      uploads.push(file);
      continue;
    }
    // Reusing a live ID is safe only when the bytes are the same.
    const live = await files.api.readAttachment(
      ws,
      { type, id, field: file.field, file: file.file },
      { signal }
    );
    if (
      live.type !== file.mime ||
      live.size !== file.bytes ||
      (await digest(await live.arrayBuffer())) !== file.sha256
    )
      throw invalidArchive();
  }
  const change: Change = before
    ? { type, id, values, action: 'update', version: before.version }
    : { type, id, values, action: 'create' };
  return { change, uploads };
}

async function verifyTargets(
  ctx: Context,
  batch: Page,
  ensure: (prefix: string) => void
) {
  const { scope, definition, run } = ctx;
  const { signal, workspace } = scope.session;
  const source = bulkSource(
    { id: workspace.id },
    signal,
    ensure,
    definition,
    run,
    scope.validFor
  );
  for (const { change } of batch.actions) {
    const prior = await source.read(change);
    if (prior === 'denied') throw denied();
    if (Array.isArray(prior)) throw stale();
    if (
      change.action === 'create'
        ? prior !== undefined
        : prior?.version !== change.version
    )
      throw stale();
  }
  scope.check();
}

function noWrites(items: BulkItem[], cancelled: boolean) {
  return {
    status: cancelled ? ('cancelled' as const) : ('finished' as const),
    items: items.map(resultOf),
    dispose: () => {},
  };
}

async function publish(
  ctx: Context,
  batch: Page,
  ensure: (prefix: string) => void,
  authority: () => string,
  input: Options
) {
  const { scope, access, confirm, files, bulk } = ctx;
  const { session } = scope;
  const { signal, workspace } = session;
  const ws = { id: workspace.id };
  input.signal?.throwIfAborted();
  scope.check();
  if (
    batch.items.some(
      item => item.status !== 'unchanged' && item.status !== 'ready'
    )
  )
    throw stale();
  if (!batch.actions.length) return noWrites([], false);
  const changes = structuredClone(batch.actions.map(item => item.change));
  const uploads = batch.actions.flatMap((item, index) =>
    item.uploads.map(file => ({ index, file }))
  );
  if (uploads.length) {
    const decision = await confirmedChange(
      access,
      session,
      confirm,
      async () => {
        await verifyTargets(ctx, batch, ensure);
        return {
          proposal: {
            kind: 'record-import-files',
            files: uploads.length,
            bytes: uploads.reduce((sum, item) => sum + item.file.bytes, 0),
            records: new Set(uploads.map(item => item.index)).size,
            types: [...new Set(uploads.map(item => item.file.type))],
            uploads: uploads.map(({ file }) => ({
              type: file.type,
              id: file.id,
              field: file.field,
              mime: file.mime,
              size: file.bytes,
              digest: file.sha256,
            })),
          },
          authorize: () => verifyTargets(ctx, batch, ensure),
          commit: async () => {
            for (const { index, file } of uploads) {
              const { type, id, field } = file;
              scope.check();
              changes[index].values[field] = await files.stageImport(
                ws,
                { type, id, field },
                file.blob,
                signal,
                authority()
              );
            }
            return true;
          },
        };
      }
    );
    if (decision === 'cancelled') return noWrites(batch.items, true);
  }
  await verifyTargets(ctx, batch, ensure);
  const preview = await bulk.previewBulk(ws, changes, { signal });
  try {
    scope.check();
    if (
      preview.items.some(
        (item, index) => item.status !== batch.items[index].status
      )
    )
      throw stale();
    return await preview.apply({ signal });
  } finally {
    preview.dispose();
  }
}

/** Retain one immutable archive and one preview page. A late apply cannot
 * pick up a newer page or revive a disposed archive. */
export function importSession(
  ctx: Context,
  initial: ImportRow[],
  relationships: ArchivedRelationship[]
) {
  const { scope, bulk } = ctx;
  const { signal, workspace } = scope.session;
  const ws = { id: workspace.id };
  const created = new Set<string>();
  let records: ImportRow[] | undefined = initial;
  let current: { key: symbol; batch: Page } | undefined;
  let busy = false;
  let prefix: string | undefined;
  const ensure = (next: string) => {
    scope.check();
    prefix ??= next;
    if (prefix !== next) throw stale();
  };
  const authority = () => {
    if (!prefix) throw stale();
    return prefix;
  };
  const dispose = () => {
    if (!records) return;
    records = undefined;
    current = undefined;
    created.clear();
    relationships = [];
    signal.removeEventListener('abort', dispose);
    ctx.stop();
  };
  signal.addEventListener('abort', dispose, { once: true });
  scope.validFor(5 * 60_000);
  function ready() {
    if (!records) throw stale();
    if (busy) throw new PluginError('busy', 'Finish the current import page');
    scope.check();
    return records;
  }
  function view(
    key: symbol,
    batch: Page,
    next: number | undefined,
    stage: 'records' | 'references'
  ) {
    return {
      stage,
      ...(next === undefined ? {} : { next }),
      items: structuredClone(batch.items),
      skipped: structuredClone(batch.skipped),
      dispose: () => {
        if (current?.key === key) current = undefined;
      },
      async apply(raw: Options = {}) {
        ready();
        const input = parse(options, raw);
        if (current?.key !== key) throw stale();
        const plan = current.batch;
        current = undefined;
        busy = true;
        const detach = scope.cancelWith(input.signal);
        try {
          const result = await publish(ctx, plan, ensure, authority, input);
          for (const row of result.items) {
            if (row.action === 'create' && row.status === 'saved')
              created.add(row.type + '/' + row.id);
          }
          return result;
        } finally {
          detach();
          busy = false;
        }
      },
    };
  }
  return {
    dispose,
    async restoreRelationships(raw: z.input<typeof pageOptions> = {}) {
      ready();
      const { offset = 0, first = 16, signal: stop } = parse(pageOptions, raw);
      const active = stop ? AbortSignal.any([signal, stop]) : signal;
      active.throwIfAborted();
      if (offset > relationships.length)
        throw new PluginError('invalid', 'Select a valid relationship offset');
      current = undefined;
      const type = relationships[offset]?.type;
      let end = offset;
      for (; end < Math.min(offset + first, relationships.length); end++) {
        const row = relationships[end];
        if (row.type !== type) break;
        if (ctx.duplicates === 'reject')
          for (const endpoint of [row.value.from, row.value.to]) {
            if (
              endpoint.kind === 'record' &&
              !created.has(endpoint.type + '/' + endpoint.id)
            )
              throw conflict();
          }
      }
      if (end === offset) return { status: 'saved' as const, completed: 0 };
      const changes = relationships
        .slice(offset, end)
        .map(row => ({ operation: 'link' as const, value: row.value }));
      busy = true;
      try {
        const result = await ctx.restore(ws, type, changes, { signal: active });
        if (result === 'cancelled')
          return { status: 'cancelled' as const, completed: 0, next: offset };
        scope.check();
        return {
          status: 'saved' as const,
          completed: result.length,
          ...(end < relationships.length ? { next: end } : {}),
        };
      } finally {
        busy = false;
      }
    },
    async page(raw: z.input<typeof pageOptions> = {}) {
      const rows = ready();
      const { offset = 0, first = 16, signal: stop } = parse(pageOptions, raw);
      const active = stop ? AbortSignal.any([signal, stop]) : signal;
      active.throwIfAborted();
      if (offset > rows.length)
        throw new PluginError('invalid', 'Select a valid archive offset');
      current = undefined;
      busy = true;
      try {
        const batch: Page = { actions: [], skipped: [], items: [] };
        let files = 0;
        const staged = new Set<string>();
        const deferred = rows[offset]?.deferred;
        let end = offset;
        for (; end < Math.min(offset + first, rows.length); end++) {
          const row = rows[end];
          if (row.deferred !== deferred) break;
          // An approval for a source must never preflight an absent target.
          if (
            files + row.files.length > 32 ||
            row.dependencies.some(id => staged.has(id))
          )
            break;
          const item = await existing(ctx, row, ensure, active, created);
          if (item) {
            staged.add(row.type + '/' + row.id);
            batch.actions.push(item);
            files += item.uploads.length;
          } else batch.skipped.push({ type: row.type, id: row.id });
        }
        if (batch.actions.length) {
          const preview = await bulk.previewBulk(
            ws,
            batch.actions.map(item => item.change),
            { signal: active }
          );
          batch.items = preview.items;
          preview.dispose();
        }
        active.throwIfAborted();
        scope.check();
        const key = Symbol();
        current = { key, batch };
        return view(
          key,
          batch,
          end < rows.length ? end : undefined,
          deferred ? 'references' : 'records'
        );
      } finally {
        busy = false;
      }
    },
  };
}
