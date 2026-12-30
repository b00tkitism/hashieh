import {
  boundedValues,
  type RecordCell,
  type RecordData,
  recordId,
  type RecordIssue,
  recordKey,
  type RecordRequest,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import { unavailable } from './access-session';
import { parse, PluginError } from './errors';
import type { WorkspaceInfo } from './workspace';

const target = {
  type: recordKey,
  id: recordId,
  values: z.custom<Record<string, unknown>>(boundedValues),
};
const change = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('create') }).strict(),
  z
    .object({
      ...target,
      action: z.literal('update'),
      version: z.string().min(1).max(128),
    })
    .strict(),
]);
export type BulkChange = z.infer<typeof change>;
type ItemStatus =
  | 'ready'
  | 'unchanged'
  | 'invalid'
  | 'denied'
  | 'conflict'
  | 'not_found'
  | 'stale';
export type BulkItem = {
  index: number;
  type: string;
  id: string;
  action: BulkChange['action'];
  fields: string[];
  status: ItemStatus;
  issues?: RecordIssue[];
};
export type BulkResult = Omit<BulkItem, 'status'> & {
  status:
    | Exclude<ItemStatus, 'ready'>
    | 'saved'
    | 'failed'
    | 'cancelled'
    | 'uncertain';
  code?: string;
};
type Values = Record<string, RecordCell | null>;
export type BulkRow = {
  item: BulkItem;
  change: BulkChange;
  before: Values;
  after: Values;
};
export type BulkDispatch = {
  before: () => void;
  refused: () => void;
  validFor?: (ms: number) => void;
};
export type BulkRun = (
  ws: WorkspaceInfo,
  spec: RecordType,
  task: RecordRequest['task'],
  input: { signal: AbortSignal },
  expected: string | undefined,
  ensure: (scope: string) => void,
  dispatch?: BulkDispatch
) => Promise<
  | { status: 'ok'; record: RecordData }
  | { status: 'invalid'; issues: RecordIssue[] }
  | { status: 'ready' }
>;
export type BulkSource = {
  read: (
    change: BulkChange
  ) => Promise<RecordData | RecordIssue[] | undefined | 'denied'>;
  write: (change: BulkChange, dispatch: BulkDispatch) => ReturnType<BulkRun>;
  spec: (type: string) => RecordType;
};

const encoder = new TextEncoder();
const maxBytes = 64 * 1024;
const length = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
const limit = () =>
  new PluginError('limit', 'Use smaller groups of record changes');
const invalid = () =>
  new PluginError('invalid', 'Expected distinct record changes');

export function parseChanges(raw: unknown) {
  if (!Array.isArray(raw) || !raw.length) throw invalid();
  if (raw.length > 32) throw limit();
  const ids = new Set<string>();
  let size = 0;
  const rows: BulkChange[] = [];
  for (const item of raw) {
    const value = structuredClone(parse(change, item));
    const key = value.type + '/' + value.id;
    if (
      ids.has(key) ||
      (value.action === 'update' && !Object.keys(value.values).length)
    )
      throw invalid();
    ids.add(key);
    size += length(value);
    if (size > maxBytes) throw limit();
    rows.push(value);
  }
  return rows;
}

export function previewSize(rows: BulkRow[]) {
  let bytes = 0;
  for (const { change, before } of rows) {
    bytes += length(change) + length(before);
    if (bytes > maxBytes) throw limit();
  }
}

export function bulkSource(
  ws: WorkspaceInfo,
  signal: AbortSignal,
  ensure: (scope: string) => void,
  spec: BulkSource['spec'],
  run: BulkRun,
  validFor: (ms: number) => void
): BulkSource {
  return {
    spec,
    async read(change) {
      const { id, type, action, values } = change;
      const schema = spec(type);
      let refused = false;
      try {
        const result = await run(
          ws,
          spec(type),
          {
            action: 'get',
            id,
            writable: {
              operation: action === 'create' ? 'create' : 'change',
              fields: Object.keys(values),
              ...(schema.scope ||
              schema.checks ||
              schema.fields.some(f => f.targetType)
                ? {
                    proposal: {
                      values,
                      ...(change.action === 'update'
                        ? { expected: change.version }
                        : {}),
                    },
                  }
                : {}),
            },
          },
          { signal },
          undefined,
          ensure,
          {
            before: () => {},
            validFor,
            refused: () => {
              refused = true;
            },
          }
        );
        if (result.status === 'invalid') return result.issues;
        if (result.status !== 'ok') throw unavailable();
        return result.record;
      } catch (error) {
        if (refused) return 'denied';
        if (error instanceof PluginError && error.code === 'not_found')
          return undefined;
        throw error;
      }
    },
    write(row, dispatch) {
      return run(
        ws,
        spec(row.type),
        { action: 'save', patch: { id: row.id, values: row.values } },
        { signal },
        row.action === 'update' ? row.version : undefined,
        ensure,
        dispatch
      );
    },
  };
}

export async function inspectChange(
  source: BulkSource,
  change: BulkChange,
  index: number
): Promise<BulkRow> {
  const { type, id, action, values } = change;
  const fields = Object.keys(values);
  const item: BulkItem = { type, id, index, action, fields, status: 'ready' };
  const before: Values = {},
    after: Values = {};
  const row = { item, change, before, after };
  const prior = await source.read(change);
  if (Array.isArray(prior)) {
    item.status = 'invalid';
    item.issues = prior;
    return row;
  }
  if (prior === 'denied') {
    item.status = 'denied';
    item.fields = [];
    return row;
  }
  if (
    change.action === 'update' &&
    (!prior || prior.version !== change.version)
  ) {
    item.status = prior ? 'stale' : 'not_found';
    return row;
  }
  if (change.action === 'create' && prior) {
    item.status = 'conflict';
    return row;
  }
  const validation = validateRecord(source.spec(type), values, prior?.values);
  // A projection may omit fields this account is not permitted to read.
  // Never infer their contents or report them missing on a partial update.
  const issues = validation.issues.filter(
    issue =>
      !prior || issue.code !== 'required' || Object.hasOwn(values, issue.field)
  );
  if (issues.length) {
    item.status = 'invalid';
    item.issues = issues;
    return row;
  }
  for (const key of fields) {
    if (prior) before[key] = prior.values[key] ?? null;
    after[key] = validation.values[key] ?? null;
  }
  if (prior && JSON.stringify(before) === JSON.stringify(after))
    item.status = 'unchanged';
  return row;
}

export function resultOf(item: BulkItem): BulkResult {
  return {
    ...item,
    status: item.status === 'ready' ? 'cancelled' : item.status,
  };
}

export async function saveChange(
  source: BulkSource,
  row: BulkRow,
  remote: boolean,
  signal: AbortSignal | undefined,
  sending: () => void
) {
  const result = resultOf(row.item);
  let inverse: BulkChange | undefined;
  let dispatched = false,
    refused = false;
  try {
    const saved = await source.write(row.change, {
      before() {
        signal?.throwIfAborted();
        dispatched = true;
        sending();
      },
      refused() {
        refused = true;
      },
    });
    if (saved.status === 'ready') throw unavailable();
    if (saved.status === 'invalid') {
      result.status = 'invalid';
      result.issues = saved.issues;
    } else {
      result.status = 'saved';
      if (row.change.action === 'update') {
        inverse = {
          type: row.change.type,
          id: row.change.id,
          action: 'update',
          version: saved.record.version,
          values: row.before,
        };
      }
    }
  } catch (error) {
    const code = error instanceof PluginError ? error.code : 'unavailable';
    if (!dispatched && signal?.aborted) return { result };
    if (refused) {
      result.status = 'failed';
      result.code = 'permission_denied';
    } else if (code === 'stale' || code === 'conflict' || code === 'not_found')
      result.status = code;
    else if (
      code === 'permission_denied' ||
      code === 'missing_capability' ||
      code === 'disposed' ||
      code === 'closed'
    )
      throw error;
    else {
      result.code = code;
      result.status =
        remote &&
        dispatched &&
        ['unavailable', 'timeout', 'offline'].includes(code)
          ? 'uncertain'
          : 'failed';
    }
  }
  return { result, inverse };
}
