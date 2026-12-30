import {
  compareNodes,
  hierarchyDepth,
  hierarchyPosition,
  hierarchyReply,
  type HierarchyRequest,
  hierarchyRequest,
} from '@affine/realtime/record-hierarchy';
import { pageOffset, pageOptions } from '@affine/realtime/record-query';
import { recordId, recordKey, type RecordType } from '@affine/realtime/records';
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
import type { BulkRun } from './record-bulk-data';
import type { recordEnrollment } from './record-enrollment';
import { localHierarchy } from './record-hierarchy-local';
import type { WorkspaceInfo } from './workspace';

const signal = z.instanceof(AbortSignal).optional();
const options = z.object({ signal }).strict();
const page = pageOptions.extend({ signal });
const children = page.extend({ parent: recordId.nullable() });
const key = z.object({ type: recordKey, id: recordId });
export const movePosition = hierarchyPosition.extend({
  scope: recordKey.optional(),
});
const current = key.extend({ version: z.string().min(1).max(128) });
const invalid = () =>
  new PluginError('invalid', 'Select a registered record hierarchy');

export function hierarchyPatch(
  spec: RecordType,
  destination: z.infer<typeof movePosition>
) {
  const { parent, order, scope: destinationScope } = destination;
  const tree = spec.hierarchy;
  if (!tree || (destinationScope && (!spec.scope?.inherit || parent)))
    throw invalid();
  return {
    [tree.parent]: parent,
    [tree.order]: order,
    ...(spec.scope?.inherit && (parent || destinationScope)
      ? { [spec.scope.field]: destinationScope ?? null }
      : {}),
  };
}

export function recordHierarchy(
  data: DataContext,
  access: AccessContext,
  definition: (type: string) => RecordType,
  enrollment: ReturnType<typeof recordEnrollment>,
  scope: (session: AccessSession) => string,
  run: BulkRun
) {
  async function traverse(
    ws: WorkspaceInfo,
    type: string,
    task: HierarchyRequest['task'],
    signal?: AbortSignal
  ) {
    const spec = definition(type);
    if (!spec.hierarchy) throw invalid();
    const session = openAccess(access, ws, ['records.read'], signal, true);
    try {
      const base = scope(session);
      const connected = session.core.local
        ? undefined
        : await enrollment.connect(session, spec);
      const prefix = connected
        ? base + connected.authority.policyVersion + '.'
        : base;
      const read = async () => {
        if (!connected)
          return localHierarchy(data, session, spec, task, prefix);
        const request = parse(hierarchyRequest, {
          ...connected,
          type,
          version: spec.version,
          task,
        });
        const raw = await session.request(pending =>
          session.core.access.recordHierarchy(request, pending)
        );
        session.validate();
        const value = hierarchyReply.safeParse(raw);
        if (!value.success) throw unavailable();
        const reply = value.data;
        enrollment.verify(session, request, reply);
        if (
          reply.type !== type ||
          reply.version !== spec.version ||
          reply.authority.leaseId !== request.authority.leaseId ||
          reply.authority.enrollmentId !== request.authority.enrollmentId ||
          reply.authority.policyVersion !== request.authority.policyVersion
        )
          throw denied();
        return reply.result;
      };
      const result = await read();
      session.validate();
      if (result.status === 'error')
        throw new PluginError(result.code, 'Record hierarchy unavailable');
      const { items, total, snapshot, next } = result;
      const start = pageOffset(task, snapshot, total);
      if (
        start === undefined ||
        items.length !== Math.min(total - start, task.first ?? 25) ||
        new Set(items.map(item => item.id)).size !== items.length
      )
        throw unavailable();
      const end = start + items.length;
      if (next !== (end < total ? snapshot + '.' + end : undefined))
        throw unavailable();
      if (task.action === 'children') {
        if (
          items.some(
            (entry, i) =>
              entry.parent !== task.parent ||
              entry.id === task.parent ||
              (i > 0 && compareNodes(items[i - 1], entry) >= 0)
          )
        )
          throw unavailable();
      } else if (
        total > hierarchyDepth ||
        items.some(
          (entry, i) =>
            entry.id === task.id ||
            entry.parent === task.id ||
            (i > 0 && items[i - 1].parent !== entry.id) ||
            (entry.parent === null) !== (start + i + 1 === total)
        )
      )
        throw unavailable();
      return {
        total,
        snapshot,
        ...(next ? { next } : {}),
        items: items.map(item => ({
          ...item,
          type,
          version: prefix + item.version,
        })),
      };
    } finally {
      session.dispose();
    }
  }
  return {
    async children(
      ws: WorkspaceInfo,
      type: string,
      input: z.input<typeof children>
    ) {
      const { signal, ...args } = parse(children, input);
      return traverse(ws, type, { action: 'children', ...args }, signal);
    },
    async ancestors(
      ws: WorkspaceInfo,
      input: z.input<typeof key>,
      opts: z.input<typeof page> = {}
    ) {
      const { type, id } = parse(key, input);
      const { signal, ...args } = parse(page, opts);
      return traverse(ws, type, { action: 'ancestors', id, ...args }, signal);
    },
    async move(
      ws: WorkspaceInfo,
      input: z.input<typeof current>,
      destination: z.input<typeof movePosition>,
      opts: z.input<typeof options> = {}
    ) {
      const { type, id, version } = parse(current, input);
      const spec = definition(type);
      const values = hierarchyPatch(spec, parse(movePosition, destination));
      const { signal } = parse(options, opts);
      const response = await run(
        ws,
        spec,
        { action: 'save', patch: { id, values } },
        { signal: signal ?? new AbortController().signal },
        version,
        () => {}
      );
      if (response.status === 'ready') throw unavailable();
      return response;
    },
  };
}
