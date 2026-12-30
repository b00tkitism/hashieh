import { attachmentField } from '@affine/realtime/record-files';
import {
  boundedValues,
  type RecordData,
  recordId,
  type RecordIssue,
  recordKey,
  type RecordPatch,
  recordReply,
  type RecordRequest,
  recordRequest,
  type RecordResult,
  type RecordType,
  validateChanges,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import type { ConfirmChange } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import type { Options } from './plugin';
import { recordApprovals } from './record-approvals';
import { recordArchives } from './record-archives';
import { recordBulk } from './record-bulk';
import type { BulkDispatch } from './record-bulk-data';
import { recordTransactions } from './record-commit';
import { recordConnections } from './record-connections';
import { recordDelivery } from './record-delivery';
import { recordDrafts } from './record-drafts';
import { recordEnrollment } from './record-enrollment';
import { recordFiles } from './record-files';
import { recordHierarchy } from './record-hierarchy';
import { recordHistory } from './record-history';
import { recordJobs } from './record-jobs';
import { recordMigrations } from './record-migrations';
import { createRecordQuery } from './record-query';
import { recordRelationships } from './record-relationships';
import { recordRemoval } from './record-remove';
import { recordSubmissions } from './record-submissions';
import { recordSubscriptions } from './record-subscriptions';
import { recordSync } from './record-sync';
import { recordViews } from './record-views';
import { localRecords } from './structured-records-local';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const target = z.object({ type: recordKey, id: recordId });
const current = target.extend({ version: z.string().min(1).max(128) });
const values = z.custom<Record<string, unknown>>(boundedValues);
const draft = target.extend({ values }).strict();
const stale = () =>
  new PluginError(
    'stale',
    'Read the current record and reconcile your changes'
  );
const incompatible = () =>
  new PluginError('version', 'A compatible record definition is required');

type Outcome =
  | { status: 'ok'; record: RecordData & { receiptOnly?: true } }
  | { status: 'invalid'; issues: RecordIssue[] };

export function structuredRecords(
  data: DataContext,
  access: AccessContext,
  confirm?: ConfirmChange,
  nativeSave?: Options['nativeSave']
) {
  const enrollment = recordEnrollment(data, access, confirm);
  const scope = revisionScope(access, 'records.read');
  const definition = (type: string) => {
    const spec = data.contributions?.recordTypes.get(parse(recordKey, type));
    if (!spec)
      throw new PluginError('invalid', 'Register this type in configure');
    return enrollment.definition(spec);
  };
  async function run(
    ws: WorkspaceInfo,
    spec: RecordType,
    task: RecordRequest['task'],
    input: z.input<typeof options> = {},
    expected?: string,
    ensure?: (scope: string) => void,
    dispatch?: BulkDispatch
  ) {
    const { signal } = parse(options, input);
    const session = openAccess(
      access,
      ws,
      [
        'records.read',
        ...(task.action === 'prepare'
          ? ['records.manage' as const]
          : task.action === 'save'
            ? [
                'records.write' as const,
                ...(Object.keys(task.patch.values).some(key =>
                  attachmentField(spec, key)
                )
                  ? ['records.files.write' as const]
                  : []),
              ]
            : []),
      ],
      signal,
      true
    );
    try {
      if (spec.scope && session.core.local)
        throw new PluginError(
          'unavailable',
          'Access scopes require a connected workspace'
        );
      const base = scope(session);
      const connected = session.core.local
        ? undefined
        : await enrollment.connect(session, spec);
      const prefix = connected
        ? base + connected.authority.policyVersion + '.'
        : base;
      ensure?.(prefix);
      if (task.action === 'get' && task.writable?.proposal?.expected) {
        const { expected } = task.writable.proposal;
        if (
          !expected.startsWith(prefix) ||
          !recordId.safeParse(expected.slice(prefix.length)).success
        )
          delete task.writable.proposal;
        else task.writable.proposal.expected = expected.slice(prefix.length);
      }
      if (task.action === 'save' && expected !== undefined) {
        if (
          !expected.startsWith(prefix) ||
          !recordId.safeParse(expected.slice(prefix.length)).success
        )
          throw stale();
        task.patch.expected = expected.slice(prefix.length);
      }
      const local = session.core.local;
      let result: RecordResult;
      let receiptOnly = false;
      if (!connected) {
        dispatch?.before();
        result = await localRecords(
          data,
          session,
          spec,
          task,
          access.host.dataAccount
        );
      } else {
        const request = parse(recordRequest, {
          ...connected,
          type: spec.type,
          version: spec.version,
          task,
        });
        const started = performance.now();
        const wall = Date.now();
        const response = await session.request(pending =>
          session.core.access.records(request, pending, {
            before: () => dispatch?.before(),
            redact: () => {
              receiptOnly = true;
            },
          })
        );
        session.validate();
        const checked = recordReply.safeParse(response);
        if (!checked.success) throw unavailable();
        const reply = checked.data;
        enrollment.verify(session, request, reply);
        if (
          reply.authority.leaseId !== request.authority.leaseId ||
          reply.authority.enrollmentId !== request.authority.enrollmentId ||
          reply.authority.policyVersion !== request.authority.policyVersion ||
          reply.workspaceId !== session.workspace.id ||
          reply.extensionId !== data.id ||
          reply.type !== spec.type ||
          reply.version !== spec.version
        )
          throw denied();
        if (reply.reviewMs !== undefined) {
          const elapsed = Math.max(
            performance.now() - started,
            Date.now() - wall
          );
          dispatch?.validFor?.(reply.reviewMs - elapsed);
        }
        result = reply.result;
      }
      session.validate();
      ensure?.(prefix);
      // A failure has no committed revision to acknowledge. Its conflict or
      // validation details could reveal a row the caller can no longer read.
      if (receiptOnly && result.status !== 'ok' && result.status !== 'ready')
        throw stale();
      if (result.status === 'error' && result.code === 'permission_denied')
        dispatch?.refused();
      if (result.status === 'error')
        throw new PluginError(
          result.code,
          'Record operation could not be completed'
        );
      if (result.status === 'ok') {
        const { record } = result;
        if (
          task.action === 'prepare' ||
          record.id !== (task.action === 'get' ? task.id : task.patch.id)
        )
          throw unavailable();
        if (receiptOnly) {
          // Acknowledge this exact revision without exposing a single value,
          // allocation sequence, timestamp or actor from the previous grant.
          return {
            status: 'ok' as const,
            record: {
              type: record.type,
              id: record.id,
              schemaVersion: record.schemaVersion,
              version: prefix + record.version,
              values: {},
              receiptOnly: true as const,
            },
          };
        }
        // Validate even a partial projection without requiring hidden fields.
        if (
          validateRecord(spec, record.values).issues.some(
            issue => issue.code !== 'required'
          )
        )
          throw incompatible();
        return {
          status: 'ok' as const,
          record: { ...record, version: prefix + record.version },
        };
      }
      if (result.status === 'ready' && task.action === 'prepare')
        return {
          status: 'ready' as const,
          scope: local ? ('local' as const) : ('server' as const),
          sequence: !local && spec.sequence === true,
        };
      if (
        result.status === 'invalid' &&
        (task.action === 'save' ||
          (task.action === 'get' && task.writable?.proposal))
      )
        return result;
      throw unavailable();
    } finally {
      session.dispose();
    }
  }
  const bulk = recordBulk(access, definition, run, confirm);
  const files = recordFiles(data, access, definition, enrollment);
  const pages = createRecordQuery(
    data,
    access,
    definition,
    enrollment,
    scope,
    confirm
  );
  const history = recordHistory(access, definition, enrollment);
  const edges = recordRelationships(
    data,
    access,
    definition,
    enrollment,
    confirm
  );
  const transactions = recordTransactions(
    access,
    definition,
    enrollment,
    scope,
    confirm
  );
  const records = {
    ...transactions,
    drafts: recordDrafts(access, definition, scope, transactions, run, confirm),
    history: history.history,
    delivery: recordDelivery(access, definition, enrollment, confirm),
    jobs: recordJobs(access, definition, enrollment, scope, confirm),
    connections: recordConnections(access, definition, enrollment, confirm),
    approvals: recordApprovals(access, definition, enrollment, scope, confirm),
    sync: recordSync(access, definition, enrollment, scope, confirm),
    remove: recordRemoval(data, access, definition, enrollment, scope, confirm),
    hierarchy: recordHierarchy(
      data,
      access,
      definition,
      enrollment,
      scope,
      run
    ),
    ...recordMigrations(data, access, definition, enrollment, confirm),
    views: recordViews(data, access, definition, enrollment, scope, confirm),
    relationships: edges.api,
    submissions: recordSubmissions(
      access,
      definition,
      enrollment,
      scope,
      confirm
    ),
    ...recordSubscriptions(access, definition, history, pages),
    ...files.api,
    ...recordArchives(
      data,
      access,
      pages.exportPage,
      files,
      pages.query,
      bulk,
      definition,
      run,
      edges,
      confirm,
      nativeSave
    ),
    query: pages.query,
    asOf: pages.asOf,
    quotas: pages.quotas,
    cache: pages.cache,
    cacheSupport: pages.cacheSupport,
    restoreCache: pages.restoreCache,
    forgetCache: pages.forgetCache,
    ...enrollment.api,
    ...bulk,
    allocateId() {
      access.check('records.write');
      return crypto.randomUUID();
    },
    validate(type: string, fields: Record<string, unknown>) {
      access.check('records.read');
      const spec = definition(type);
      const checked = validateRecord(spec, parse(values, fields));
      return checked.issues.length
        ? checked.issues
        : validateChanges(spec, 'admin', checked.values);
    },
    async prepare(
      ws: WorkspaceInfo,
      type: string,
      input?: z.input<typeof options>
    ) {
      const schema = definition(type);
      const result = await run(
        ws,
        schema,
        { action: 'prepare', schema },
        input
      );
      if (result.status !== 'ready') throw unavailable();
      return result;
    },
    async get(
      ws: WorkspaceInfo,
      ref: z.input<typeof target>,
      input?: z.input<typeof options>
    ) {
      const { id, type } = parse(target, ref);
      const result = await run(
        ws,
        definition(type),
        { action: 'get', id },
        input
      );
      if (result.status !== 'ok') throw unavailable();
      return result.record;
    },
    async create(
      ws: WorkspaceInfo,
      record: z.input<typeof draft>,
      input?: z.input<typeof options>
    ): Promise<Outcome> {
      const { type, id, values } = parse(draft, record);
      const patch: RecordPatch = { id, values: structuredClone(values) };
      const result = await run(
        ws,
        definition(type),
        { action: 'save', patch },
        input
      );
      if (result.status === 'ready') throw unavailable();
      return result;
    },
    async update(
      ws: WorkspaceInfo,
      ref: z.input<typeof current>,
      fields: Record<string, unknown>,
      input?: z.input<typeof options>
    ): Promise<Outcome> {
      const { type, id, version } = parse(current, ref);
      const patch: RecordPatch = {
        id,
        values: structuredClone(parse(values, fields)),
      };
      const result = await run(
        ws,
        definition(type),
        { action: 'save', patch },
        input,
        version
      );
      if (result.status === 'ready') throw unavailable();
      return result;
    },
  };
  // Capture these operations before the extension can replace anything on
  // ctx.records. The host resolves visible projections through its own reads.
  return {
    records,
    referenceData: { run, definition },
  };
}
