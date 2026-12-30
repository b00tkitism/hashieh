import {
  expressionScope,
  groupOffset,
  pageOffset,
  pageOptions,
  persistSelection,
  queryFields,
  queryReply,
  type QueryRequest,
  queryRequest,
  type RecordPage,
  type RecordQuery,
  recordQuery,
  type RecordSnapshot,
  type RecordSnapshotRequest,
  recordSnapshotRequest,
} from '@affine/realtime/record-query';
import { recordQuotaReport } from '@affine/realtime/record-quota';
import {
  type RecordType,
  validateRecord,
  validRecordValue,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { ConfirmChange } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import type { recordEnrollment } from './record-enrollment';
import { offlineRecords } from './record-offline';
import { localPage } from './record-query-local';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const cacheOptions = options.extend({ persist: persistSelection.optional() });

function checkBuckets(page: RecordPage, spec: RecordType, q: RecordQuery) {
  const { buckets, snapshot, total } = page;
  const { grouping } = q;
  if (!buckets && !grouping) return;
  if (
    !buckets ||
    !grouping ||
    buckets.total > total ||
    !!buckets.total !== !!total
  )
    throw unavailable();
  const start = groupOffset(q.groupAfter, snapshot, buckets.total);
  if (
    start === undefined ||
    buckets.items.length >
      Math.min(q.groupFirst ?? 25, buckets.total - start) ||
    (!buckets.items.length && buckets.total > start) ||
    (q.groupFirst !== undefined &&
      buckets.items.length !== Math.min(q.groupFirst, buckets.total - start)) ||
    new Set(buckets.items.map(x => JSON.stringify(x.path))).size !==
      buckets.items.length
  )
    throw unavailable();
  const end = start + buckets.items.length;
  if (
    buckets.next !==
    (end < buckets.total ? 'g' + snapshot + '.' + end : undefined)
  )
    throw unavailable();
  const parents = new Map<string, number>();
  let sum = 0;
  for (const group of buckets.items) {
    if (
      group.path.length !== grouping.length ||
      group.parents.length !== grouping.length - 1 ||
      !group.count ||
      !!group.measures !== !!q.measure ||
      (group.measures &&
        (group.measures.present + group.measures.missing !== group.count ||
          (group.measures.average === null) !== (group.measures.present === 0)))
    )
      throw unavailable();
    sum += group.count;
    let previous = total;
    for (const [i, count] of group.parents.entries()) {
      const prefix = JSON.stringify(group.path.slice(0, i + 1));
      if (
        count > previous ||
        count < group.count ||
        (parents.has(prefix) && parents.get(prefix) !== count)
      )
        throw unavailable();
      parents.set(prefix, count);
      previous = count;
    }
    for (const [i, value] of group.path.entries()) {
      if (value === null) continue;
      const d = grouping[i];
      if (d.bucket) {
        if (!validRecordValue({ key: 'date', kind: 'date' }, value))
          throw unavailable();
      } else {
        const f = 'field' in d && spec.fields.find(f => f.key === d.field);
        if (!f || !validRecordValue(f, value)) throw unavailable();
      }
    }
  }
  if (sum > total || (start === 0 && !buckets.next && sum !== total))
    throw unavailable();
}

export function checked(
  page: RecordPage,
  spec: RecordType,
  q: RecordQuery,
  prefix: string
) {
  checkBuckets(page, spec, q);
  const offset = pageOffset(q, page.snapshot, page.total);
  const items = page.items;
  if (
    offset === undefined ||
    items.length > (q.first ?? 25) ||
    items.length + offset > page.total ||
    (!items.length && page.total) ||
    new Set(items.map(item => item.id)).size !== items.length
  )
    throw unavailable();
  const end = offset + items.length;
  if (
    page.next !== (end < page.total ? page.snapshot + '.' + end : undefined) ||
    !!q.groupBy !== !!page.groups ||
    !!q.measure !== !!page.measures
  )
    throw unavailable();
  if (
    page.measures &&
    page.measures.missing + page.measures.present !== page.total
  )
    throw unavailable();
  if (
    page.groups &&
    (page.groups.reduce((n, g) => n + g.count, 0) !== page.total ||
      new Set(page.groups.map(g => g.key)).size !== page.groups.length ||
      page.groups.some(
        g =>
          !g.count ||
          !!g.measures !== !!q.measure ||
          (g.measures && g.measures.missing + g.measures.present !== g.count)
      ))
  )
    throw unavailable();
  return {
    ...page,
    items: items.map(item => {
      if (
        item.type !== spec.type ||
        item.schemaVersion !== spec.version ||
        validateRecord(spec, item.values).issues.some(
          i => i.code !== 'required'
        )
      )
        throw unavailable();
      return { ...item, version: prefix + item.version };
    }),
  };
}

export function createRecordQuery(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  type Args = z.input<typeof options> | undefined;
  const vault = offlineRecords(access, scope, confirm);
  function remote(
    session: AccessSession,
    spec: RecordType,
    task: QueryRequest['task']
  ) {
    return access.entry.timings.run('records.' + task.action, () =>
      requestPage(session, spec, task)
    );
  }
  async function requestPage(
    session: AccessSession,
    spec: RecordType,
    task: QueryRequest['task']
  ) {
    const connected = await enrollment.connect(session, spec);
    const request = parse(queryRequest, {
      ...connected,
      type: spec.type,
      version: spec.version,
      task,
    });
    const response = await session.request(pending =>
      session.core.access.recordQuery(request, pending)
    );
    session.validate();
    const parsed = queryReply.safeParse(response);
    if (!parsed.success) throw unavailable();
    const reply = parsed.data;
    enrollment.verify(session, request, reply);
    if (
      reply.authority.leaseId !== request.authority.leaseId ||
      reply.authority.enrollmentId !== request.authority.enrollmentId ||
      reply.authority.policyVersion !== request.authority.policyVersion ||
      reply.type !== spec.type ||
      reply.version !== spec.version
    )
      throw denied();
    if (reply.result.status === 'error')
      throw new PluginError(
        reply.result.code,
        'Record query could not be completed'
      );

    return reply;
  }

  async function fetchPage(
    ws: WorkspaceInfo,
    type: string,
    q: RecordQuery,
    input: Args,
    archive: boolean
  ): Promise<RecordPage>;
  async function fetchPage(
    ws: WorkspaceInfo,
    type: string,
    q: RecordQuery,
    input: Args,
    archive: false,
    historical: RecordSnapshotRequest
  ): Promise<RecordSnapshot>;
  async function fetchPage(
    ws: WorkspaceInfo,
    type: string,
    q: RecordQuery,
    input: z.input<typeof options> | undefined,
    archive: boolean,
    historical?: RecordSnapshotRequest
  ): Promise<RecordPage | RecordSnapshot> {
    const spec = definition(type);
    const { signal } = parse(options, input ?? {});
    const session = openAccess(
      access,
      ws,
      archive
        ? ['records.read', 'records.export']
        : historical
          ? ['records.read', 'records.history']
          : ['records.read'],
      signal,
      true
    );
    try {
      const base = scope(session);
      if (!queryFields(spec, q))
        throw new PluginError('invalid', 'Check filter types and fields');
      if (session.core.local) {
        if (historical) throw unavailable();
        const page = await localPage(data, session, spec, q, base);
        session.validate();
        return checked(page, spec, q, base);
      }
      const reply = await remote(
        session,
        spec,
        archive
          ? {
              action: 'export',
              spec: q,
              types: [...(data.contributions?.recordTypes.keys() ?? [])],
            }
          : historical
            ? { action: 'as-of', spec: historical }
            : { action: 'query', spec: q }
      );
      if (historical) {
        const response = reply.result;
        if (response.status === 'gap') return response;
        if (
          response.status !== 'snapshot' ||
          response.at !== historical.at ||
          response.series.length !== (historical.series?.length ?? 0) ||
          response.series.some(
            (sample, i) =>
              sample.at !== historical.series?.[i] ||
              !!sample.measures !== !!q.measure ||
              (sample.measures &&
                sample.measures.present + sample.measures.missing !==
                  sample.total) ||
              (sample.at === historical.at &&
                (sample.total !== response.page.total ||
                  JSON.stringify(sample.measures) !==
                    JSON.stringify(response.page.measures)))
          )
        )
          throw unavailable();
        return {
          ...response,
          page: checked(response.page, spec, q, 'history.'),
        };
      }
      if (reply.result.status !== 'page') throw unavailable();
      const { status: _status, ...page } = reply.result;
      return checked(page, spec, q, base + reply.authority.policyVersion + '.');
    } finally {
      session.dispose();
    }
  }
  return {
    async quotas(ws: WorkspaceInfo, type: string, input?: Args) {
      const spec = definition(type);
      const { signal } = parse(options, input ?? {});
      const history = access.host.grants.has(access.entry, 'records.history');
      const session = openAccess(
        access,
        ws,
        history ? ['records.read', 'records.history'] : ['records.read'],
        signal
      );
      try {
        const { result } = await remote(session, spec, {
          action: 'quotas',
          spec: { capacity: true },
        });
        session.validate();
        if (result.status !== 'quotas') throw unavailable();
        const checked = recordQuotaReport.safeParse(result.report);
        if (!checked.success) throw unavailable();
        if (!history) delete checked.data.history;
        return checked.data;
      } finally {
        session.dispose();
      }
    },
    cacheSupport: vault.cacheSupport,
    async restoreCache(ws: WorkspaceInfo, type: string, input?: Args) {
      return vault.open(
        ws,
        definition(type),
        parse(options, input ?? {}).signal
      );
    },
    async forgetCache(ws: WorkspaceInfo, type: string, input?: Args) {
      return vault.forget(
        ws,
        definition(type),
        parse(options, input ?? {}).signal
      );
    },
    async cache(
      ws: WorkspaceInfo,
      type: string,
      q: RecordQuery = {},
      input?: z.input<typeof cacheOptions>
    ) {
      const spec = definition(type);
      const { signal, persist } = parse(cacheOptions, input ?? {});
      const query = parse(recordQuery, q);
      const fields = queryFields(spec, query);
      if (
        !fields ||
        (persist &&
          (!fields.every(key => persist.fields.includes(key)) ||
            persist.fields.some(key => {
              const field = spec.fields.find(f => f.key === key);
              return (
                !field ||
                key === spec.scope?.field ||
                ['reference', 'attachment', 'choices'].includes(field.kind)
              );
            }))) ||
        query.after ||
        query.snapshot ||
        query.measure ||
        query.grouping ||
        query.groupBy ||
        expressionScope(query.where).paths.length
      )
        throw new PluginError(
          'invalid',
          'Select a single page of scalar fields'
        );
      return vault.open(
        ws,
        spec,
        signal,
        async session => {
          const reply = await remote(session, spec, {
            action: 'cache',
            spec: query,
            ...(persist ? { persist } : {}),
          });
          const page = reply.result;
          if (
            page.status !== 'cached' ||
            !!page.persistent !== !!persist ||
            page.items.length > (query.first ?? 25) ||
            new Set(page.items.map(row => row.id)).size !== page.items.length
          )
            throw unavailable();
          const prefix = reply.authority.policyVersion + '.';
          const items = page.items.map(row => {
            if (
              row.type !== spec.type ||
              row.schemaVersion !== spec.version ||
              Object.entries(row.values).some(([key, value]) => {
                const field = spec.fields.find(f => f.key === key);
                return (
                  !field ||
                  (persist && !persist.fields.includes(key)) ||
                  spec.scope?.field === key ||
                  ['reference', 'attachment', 'choices'].includes(field.kind) ||
                  !validRecordValue(field, value)
                );
              })
            )
              throw unavailable();
            return { ...row, version: prefix + row.version };
          });
          return {
            items,
            validFor: page.validFor,
            async authorize() {
              const { authority } = await enrollment.connect(session, spec);
              if (
                authority.policyVersion !== reply.authority.policyVersion ||
                authority.enrollmentId !== reply.authority.enrollmentId
              )
                throw denied();
            },
          };
        },
        persist
      );
    },
    async query(
      ws: WorkspaceInfo,
      type: string,
      q: RecordQuery = {},
      input?: z.input<typeof options>
    ) {
      return fetchPage(ws, type, parse(recordQuery, q), input, false);
    },
    async asOf(
      ws: WorkspaceInfo,
      type: string,
      input: RecordSnapshotRequest,
      opts?: Args
    ) {
      const historical = parse(recordSnapshotRequest, input);
      return fetchPage(
        ws,
        type,
        historical.query ?? {},
        opts,
        false,
        historical
      );
    },
    async exportPage(
      ws: WorkspaceInfo,
      type: string,
      q: z.input<typeof pageOptions> = {},
      input?: z.input<typeof options>
    ) {
      return fetchPage(ws, type, parse(pageOptions, q), input, true);
    },
  };
}
