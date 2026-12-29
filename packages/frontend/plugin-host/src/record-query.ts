import {
  pageOffset,
  pageOptions,
  queryFields,
  queryReply,
  queryRequest,
  type RecordPage,
  type RecordQuery,
  recordQuery,
} from '@affine/realtime/record-query';
import { type RecordType, validateRecord } from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import type { recordEnrollment } from './record-enrollment';
import { localPage } from './record-query-local';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();

export function checked(
  page: RecordPage,
  spec: RecordType,
  q: RecordQuery,
  prefix: string
) {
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
  scope: (session: AccessSession) => string
) {
  async function fetchPage(
    ws: WorkspaceInfo,
    type: string,
    q: RecordQuery,
    input: z.input<typeof options> | undefined,
    archive: boolean
  ) {
    const spec = definition(type);
    const { signal } = parse(options, input ?? {});
    const session = openAccess(
      access,
      ws,
      archive ? ['records.read', 'records.export'] : ['records.read'],
      signal,
      true
    );
    try {
      const base = scope(session);
      if (!queryFields(spec, q))
        throw new PluginError('invalid', 'Check filter types and fields');
      if (session.core.local) {
        const page = await localPage(data, session, spec, q, base);
        session.validate();
        return checked(page, spec, q, base);
      }
      const connected = await enrollment.connect(session, spec);
      const request = parse(queryRequest, {
        ...connected,
        type: spec.type,
        version: spec.version,
        task: archive
          ? {
              action: 'export',
              spec: q,
              types: [...(data.contributions?.recordTypes.keys() ?? [])],
            }
          : { action: 'query', spec: q },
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
      const { status: _status, ...page } = reply.result;
      return checked(
        page,
        spec,
        q,
        base + connected.authority.policyVersion + '.'
      );
    } finally {
      session.dispose();
    }
  }
  return {
    async query(
      ws: WorkspaceInfo,
      type: string,
      q: RecordQuery = {},
      input?: z.input<typeof options>
    ) {
      return fetchPage(ws, type, parse(recordQuery, q), input, false);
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
