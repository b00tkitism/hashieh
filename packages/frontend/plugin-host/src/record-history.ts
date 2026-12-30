import {
  historyOptions,
  historyReply,
  type HistoryRequest,
  historyRequest,
  type RecordEvent,
} from '@affine/realtime/record-history';
import {
  type RecordData,
  type RecordType,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { parse, PluginError } from './errors';
import type { recordEnrollment } from './record-enrollment';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type HistoryOptions = z.input<typeof historyOptions>;
function snapshots(spec: RecordType, event: RecordEvent) {
  const project = (row: RecordData | null) => {
    if (!row) return null;
    if (
      row.schemaVersion !== spec.version ||
      validateRecord(spec, row.values).issues.some(i => i.code !== 'required')
    )
      throw unavailable();
    return { ...row, version: 'history.' + row.version };
  };
  return {
    ...event,
    before: project(event.before),
    after: project(event.after),
  };
}

export function recordHistory(
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>
) {
  async function send(
    session: AccessSession,
    spec: RecordType,
    task: HistoryRequest['task']
  ) {
    const connected = await enrollment.connect(session, spec);
    const request = parse(historyRequest, {
      ...connected,
      type: spec.type,
      version: spec.version,
      task,
    });
    const raw = await session.request(signal =>
      session.core.access.recordHistory(request, signal)
    );
    session.validate();
    const reply = historyReply.safeParse(raw);
    if (!reply.success) throw unavailable();
    enrollment.verify(session, request, reply.data);
    const { authority, type, version, result } = reply.data;
    if (
      type !== spec.type ||
      version !== spec.version ||
      authority.leaseId !== request.authority.leaseId ||
      authority.policyVersion !== request.authority.policyVersion ||
      authority.enrollmentId !== request.authority.enrollmentId
    )
      throw denied();
    if (result.status === 'error')
      throw new PluginError(result.code, 'Record history unavailable');
    return result;
  }
  const read = async (
    session: AccessSession,
    spec: RecordType,
    query: HistoryOptions
  ) => {
    const result = await send(session, spec, {
      action: 'history',
      spec: query,
    });
    if (result.status === 'head') throw unavailable();
    if (result.status === 'gap') {
      if (!query.after) throw unavailable();
      return result;
    }
    const { events, more, cursor } = result;
    if (
      events.length > (query.first ?? 8) ||
      (query.tail && events.length) ||
      (more && !events.length) ||
      new Set(events.map(e => e.eventId)).size !== events.length ||
      events.some(
        e =>
          e.type !== spec.type ||
          (query.id && e.id !== query.id) ||
          query.after?.startsWith(e.eventId + '.')
      ) ||
      (events.length
        ? !cursor.startsWith(events[events.length - 1].eventId + '.')
        : query.after && cursor !== query.after)
    )
      throw unavailable();
    return { ...result, events: events.map(event => snapshots(spec, event)) };
  };
  return {
    read,
    async head(session: AccessSession, spec: RecordType) {
      const result = await send(session, spec, { action: 'head' });
      if (result.status !== 'head') throw unavailable();
      return result;
    },
    async history(
      ws: WorkspaceInfo,
      type: string,
      query: HistoryOptions = {},
      input: z.input<typeof options> = {}
    ) {
      const spec = definition(type),
        q = parse(historyOptions, query);
      const session = openAccess(
        access,
        ws,
        ['records.read', 'records.history'],
        parse(options, input).signal
      );
      try {
        const start = performance.now(),
          wall = Date.now();
        const result = await read(session, spec, q);
        session.validate();
        if (result.status === 'gap') return result;
        const { validFor, ...page } = result;
        if (validFor <= Math.max(performance.now() - start, Date.now() - wall))
          throw denied();
        return page;
      } finally {
        session.dispose();
      }
    },
  };
}
