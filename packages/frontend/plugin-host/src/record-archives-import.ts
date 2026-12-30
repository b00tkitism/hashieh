import type { RecordType, RecordValues } from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import {
  type ArchivedFile,
  type ArchivedRelationship,
  invalidArchive,
} from './record-archives-format';
import type { ImportRow } from './record-archives-map';
import {
  hasRelationship,
  reconcileRow,
  type RestorePlan,
  staleRestore as stale,
} from './record-archives-resume';
import { getRestoreRecord } from './record-archives-rules';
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
  list: ReturnType<typeof recordRelationships>['api']['list'];
  plan?: RestorePlan;
  duplicates: 'reject' | 'skip' | 'merge';
  stop: () => void;
};
type Item = { change: Change; uploads: ArchivedFile[] };
type Page = {
  actions: Item[];
  skipped: { id: string; type: string }[];
  items: BulkItem[];
};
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
  created: Set<string>,
  recovered?: { base: ImportRow; deferred?: ImportRow; completed: boolean }
) {
  const { scope, definition, run, files } = ctx;
  const ws = { id: scope.session.workspace.id };
  const { type, id, values } = row;
  const before = await getRestoreRecord(
    ws,
    definition(type),
    row,
    run,
    ensure,
    signal
  );
  if (recovered && before) {
    const linked = await reconcileRow(
      recovered.base,
      recovered.deferred,
      before.values,
      files.api.readAttachment,
      ws,
      signal
    );
    if (!row.deferred || linked) return;
    if (recovered.completed) throw stale();
  }
  if ((row.deferred || recovered?.completed) && !before) throw stale();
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
export async function importSession(
  ctx: Context,
  initial: ImportRow[],
  relationships: ArchivedRelationship[]
) {
  const { scope, bulk } = ctx;
  const { signal, workspace } = scope.session;
  const ws = { id: workspace.id };
  const created = new Set<string>();
  const cursor = ctx.plan;
  const indexed = new Map<string, { base: ImportRow; deferred?: ImportRow }>();
  if (cursor)
    for (const row of initial) {
      const id = row.type + '/' + row.id;
      if (!row.deferred) indexed.set(id, { base: row });
      else {
        const current = indexed.get(id);
        if (!current) throw invalidArchive();
        current.deferred = row;
      }
    }
  let records: ImportRow[] | undefined = initial;
  let current: { key: symbol; batch: Page; end: number } | undefined;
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
    indexed.clear();
    relationships = [];
    signal.removeEventListener('abort', dispose);
    ctx.stop();
  };
  scope.validFor(5 * 60_000);
  async function inspect(
    row: ImportRow,
    active: AbortSignal,
    completed = false,
    position?: number
  ) {
    const value = indexed.get(row.type + '/' + row.id);
    const item = await existing(
      ctx,
      row,
      ensure,
      active,
      created,
      value &&
        (completed ||
          row.deferred ||
          (position !== undefined &&
            cursor?.pending !== undefined &&
            position < cursor.pending))
        ? { ...value, completed }
        : undefined
    );
    active.throwIfAborted();
    scope.check();
    return item;
  }
  async function present(row: ArchivedRelationship, active: AbortSignal) {
    ctx.access.check('records.share');
    const found = await hasRelationship(row, ctx.list, ws, active);
    active.throwIfAborted();
    scope.check();
    ctx.access.check('records.share');
    return found;
  }
  if (cursor) {
    if (
      cursor.offset > initial.length ||
      (cursor.pending !== undefined &&
        (cursor.pending <= cursor.offset ||
          cursor.pending > cursor.offset + 16 ||
          cursor.pending > initial.length)) ||
      cursor.links > relationships.length ||
      (cursor.links && cursor.offset !== initial.length)
    )
      throw stale();
    // Never trust a caller-supplied offset. Recheck each acknowledged target
    // under this destination's current grants, membership and policy.
    for (let i = 0; i < cursor.offset; i++) {
      const row = initial[i];
      if (await inspect(row, signal, true)) throw stale();
      created.add(row.type + '/' + row.id);
    }
    for (let i = 0; i < cursor.links; i++)
      if (!(await present(relationships[i], signal))) throw stale();
  }
  scope.check();
  signal.addEventListener('abort', dispose, { once: true });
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
        input.signal?.throwIfAborted();
        const plan = current.batch;
        current = undefined;
        busy = true;
        const detach = scope.cancelWith(input.signal);
        try {
          if (cursor) {
            const rows = records;
            if (!rows) throw stale();
            for (const skip of plan.skipped) {
              const row = rows
                .slice(cursor.offset, next ?? rows.length)
                .find(item => item.id === skip.id && item.type === skip.type);
              if (!row || (await inspect(row, signal, true))) throw stale();
            }
          }
          const result = await publish(ctx, plan, ensure, authority, input);
          if (
            cursor &&
            records &&
            result.status === 'finished' &&
            result.items.every(
              item => item.status === 'saved' || item.status === 'unchanged'
            )
          ) {
            cursor.offset = next ?? records.length;
            if (cursor.pending !== undefined && cursor.offset >= cursor.pending)
              delete cursor.pending;
            for (const skip of plan.skipped)
              created.add(skip.type + '/' + skip.id);
          }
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
    ...(cursor
      ? {
          checkpoint: () => {
            ready();
            // Only a dry page with no conflicts may be reconciled after a
            // lost response. An ordinary saved cursor proves nothing about
            // collisions on subsequent pages.
            if (
              current &&
              current.end > cursor.offset &&
              current.batch.items.every(
                item => item.status === 'ready' || item.status === 'unchanged'
              )
            )
              return {
                ...cursor,
                pending: Math.max(current.end, cursor.pending ?? 0),
              };
            return { ...cursor };
          },
        }
      : {}),
    async restoreRelationships(raw: z.input<typeof pageOptions> = {}) {
      const rows = ready();
      const {
        offset = cursor?.links ?? 0,
        first = 16,
        signal: stop,
      } = parse(pageOptions, raw);
      if (cursor && (cursor.offset !== rows.length || cursor.links !== offset))
        throw stale();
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
      busy = true;
      try {
        const changes = [];
        for (const row of relationships.slice(offset, end)) {
          if (cursor && (await present(row, active))) continue;
          changes.push({ operation: 'link' as const, value: row.value });
        }
        const result = changes.length
          ? await ctx.restore(ws, type, changes, { signal: active })
          : [];
        if (result === 'cancelled')
          return { status: 'cancelled' as const, completed: 0, next: offset };
        scope.check();
        if (cursor) cursor.links = end;
        return {
          status: 'saved' as const,
          completed: end - offset,
          ...(end < relationships.length ? { next: end } : {}),
        };
      } finally {
        busy = false;
      }
    },
    async page(raw: z.input<typeof pageOptions> = {}) {
      const rows = ready();
      const {
        offset = cursor?.offset ?? 0,
        first = 16,
        signal: stop,
      } = parse(pageOptions, raw);
      if (cursor && cursor.offset !== offset) throw stale();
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
          const item = await inspect(row, active, false, end);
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
        current = { key, batch, end };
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
