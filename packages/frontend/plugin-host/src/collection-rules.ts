import { z } from 'zod';

import {
  isTypedProperty,
  validTypedRule,
} from '../../core/src/modules/workspace-property/typed';
import {
  type AccessContext,
  type AccessSession,
  denied,
  unavailable,
} from './access-session';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { authorizeShared, whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { abortable, awaitTables, bounded } from './lifetime';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { visible } from './organisation-shared';
import { watchPropertyPeople } from './property-people';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const relative = [
  'last-3-days',
  'last-7-days',
  'last-15-days',
  'last-30-days',
  'this-week',
  'this-month',
  'this-quarter',
  'this-year',
] as const;
const operators = [
  'is',
  'is-not',
  'is-empty',
  'is-not-empty',
  'include',
  'include-all',
  'include-any-of',
  'not-include-all',
  'not-include-any-of',
  '=',
  '≠',
  '>',
  '<',
  '≥',
  '≤',
  'after',
  'before',
  'between',
  ...relative,
  'match',
] as const;
const condition = z
  .object({ method: z.enum(operators), value: z.string().max(4096).optional() })
  .strict();
const filter = z.discriminatedUnion('type', [
  condition.extend({
    type: z.literal('property'),
    key: z.string().min(1).max(512),
  }),
  condition.extend({
    type: z.literal('system'),
    key: z.enum([
      'tags',
      'title',
      'favorite',
      'shared',
      'docPrimaryMode',
      'createdAt',
      'updatedAt',
      'createdBy',
      'updatedBy',
      'template',
      'edgelessTheme',
      'pageWidth',
      'journal',
      'integrationType',
    ]),
  }),
]);
const expression = z.array(filter).max(50);
const idSchema = z.string().refine(validId);
const ref = z.object({ id: idSchema, version: z.string().min(1).max(128) });
const cancel = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = cancel.extend({
  limit: z.number().int().min(1).max(100).optional(),
  after: idSchema.optional(),
});
type Filter = z.infer<typeof filter>;
type Layout = Awaited<ReturnType<CoreDocuments['propertyLayout']>>;
type Rules = { id: string; version: string; filters: Filter[] };

const invalid = () =>
  new PluginError('invalid', 'Unsupported collection condition or value');
const stale = () =>
  new PluginError('stale', 'Read the current collection and try again');
const dates = ['after', 'before', 'between', ...relative];
const booleans = ['is', 'is-not'];
const builtin = new Map<string, readonly string[]>([
  ['title', ['match']],
  ['favorite', ['is']],
  ['shared', ['is']],
  [
    'tags',
    [
      'include-all',
      'not-include-all',
      'include-any-of',
      'not-include-any-of',
      'is-empty',
      'is-not-empty',
    ],
  ],
  ['createdAt', dates],
  ['updatedAt', dates],
  ['createdBy', ['include']],
  ['updatedBy', ['include']],
  ...[
    'docPrimaryMode',
    'template',
    'journal',
    'edgelessTheme',
    'pageWidth',
    'integrationType',
  ].map(key => [key, booleans] as const),
]);
const enums = new Map([
  ['docPrimaryMode', ['page', 'edgeless']],
  ['pageWidth', ['standard', 'fullWidth']],
  ['edgelessTheme', ['system', 'dark', 'light']],
  ['integrationType', ['readwise']],
]);
function day(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    new Date(value + 'T00:00:00Z').toJSON()?.startsWith(value)
  );
}
function validValue(
  type: string,
  { method, value }: Filter,
  tags: Set<string>
) {
  if (
    method === 'is-empty' ||
    method === 'is-not-empty' ||
    relative.some(m => m === method)
  )
    return value === undefined || value === '';
  if (value === undefined || value.includes('\0')) return false;
  switch (type) {
    case 'text':
      return true;
    case 'title':
      return !!value.trim();
    case 'number':
      return !!value.trim() && Number.isFinite(Number(value));
    case 'tags':
    case 'createdBy':
    case 'updatedBy': {
      const ids = value.split(',');
      return (
        ids.length <= 100 &&
        ids.every(id => validId(id) && (type !== 'tags' || tags.has(id)))
      );
    }
    case 'date':
    case 'createdAt':
    case 'updatedAt': {
      const parts = value.split(',');
      return method === 'between'
        ? parts.length === 2 && parts.every(day) && parts[0] <= parts[1]
        : day(value);
    }
    case 'favorite':
    case 'shared':
    case 'checkbox':
    case 'template':
    case 'journal':
      return value === 'true' || value === 'false';
    default:
      return enums.get(type)?.includes(value) === true;
  }
}

// Validate before querying providers. A skipped condition could widen the
// result. A removed tag should still be readable so the user can repair it.
function checkFilters(
  filters: Filter[],
  docs: CoreDocuments,
  layout: Layout,
  access: AccessContext,
  saved = false
) {
  const tags = new Set(docs.tags().map(t => t.id));
  const fields = new Map(layout().map(({ field }) => [field.id, field]));
  const grants = new Set<'links.read' | 'members.read'>();
  const versions = new Map<string, string | undefined>();
  let people: Set<string> | undefined;
  for (const item of filters) {
    const field = item.type === 'property' ? fields.get(item.key) : undefined;
    if (item.type === 'property') versions.set(item.key, field?.version);
    const type =
      item.type === 'system'
        ? item.key
        : (field?.type ?? docs.storedType(item.key) ?? item.key);
    const methods: readonly string[] | undefined =
      item.type === 'system' ? builtin.get(item.key) : field?.operators;
    if (
      !saved &&
      (!methods?.includes(item.method) ||
        !(isTypedProperty(type)
          ? validTypedRule(type, item, field?.options ?? [])
          : validValue(type, item, tags)))
    )
      throw invalid();
    if (
      type === 'person' ||
      (item.type === 'property' &&
        item.method === 'include' &&
        type !== 'createdBy' &&
        type !== 'updatedBy')
    ) {
      people ??= new Set();
      if (item.value) {
        for (const user of item.value.split(',')) {
          if (!validId(user)) throw invalid();
          people.add(user);
        }
      }
    }
    if (type === 'shared') grants.add('links.read');
    if (
      type === 'person' ||
      type === 'createdBy' ||
      type === 'updatedBy' ||
      item.method === 'include'
    )
      grants.add('members.read');
  }
  return {
    signals: [...grants].map(key =>
      access.host.grants.signal(access.entry, key)
    ),
    people,
    checkLayout() {
      if (!versions.size) return;
      const current = new Map(
        layout().map(({ field }) => [field.id, field.version])
      );
      for (const [key, version] of versions)
        if (current.get(key) !== version) throw stale();
    },
  };
}

// The saved filter itself can disclose a person even when the preview is
// empty. Hold both the extension grants and live membership until delivery.
async function filterAccess(
  session: AccessSession,
  ...checked: ReturnType<typeof checkFilters>[]
) {
  const grants = checked.flatMap(item => item.signals);
  const signal = AbortSignal.any([session.signal, ...grants]);
  const needsPeople = checked.some(item => item.people);
  const ids = [
    ...new Set(checked.flatMap(item => (item.people ? [...item.people] : []))),
  ];
  if (checked.some(item => (item.people?.size ?? 0) > 32))
    throw new PluginError('limit', 'Check at most 32 people per filter set');
  const guard = needsPeople ? await watchPropertyPeople(session) : undefined;
  const check = () => {
    session.validate();
    signal.throwIfAborted();
    guard?.check();
    for (const item of checked) item.checkLayout();
  };
  const verify = async () => {
    check();
    if (guard) {
      // A replacement may differ by all 32 IDs. Validate both sets, without
      // charging the first set against the proposed set's limit.
      if (!(await guard.verify(ids.slice(0, 32)))) throw denied();
      if (ids.length > 32 && !(await guard.verify(ids.slice(32))))
        throw denied();
    }
    check();
  };
  try {
    await verify();
    return { signal, verify, check, dispose: () => guard?.dispose() };
  } catch (error) {
    guard?.dispose();
    throw error;
  }
}

function snapshot(session: AccessSession, id: string) {
  const stored = session.core.collections.rules(id);
  if (!stored) throw new PluginError('not_found', 'Collection unavailable');
  const parsed = expression.safeParse(stored.filters);
  if (!parsed.success) throw unavailable();
  return {
    state: { id, version: stored.version, filters: parsed.data },
    manual: stored.manual,
  };
}

async function nativePreview(
  session: AccessSession,
  filters: Filter[],
  manual: string[],
  signal: AbortSignal
) {
  if (filters.some(f => f.type === 'system' && f.key === 'title')) {
    await awaitTables(signal, pending =>
      session.core.collections.waitForTitles(pending)
    );
  }
  // The native public-pages provider emits cached IDs before revalidation.
  // Use one current snapshot for a one-shot preview, even for "not shared".
  const shareFilters = filters.filter(
    f => f.type === 'system' && f.key === 'shared'
  );
  const native = filters.filter(f => !shareFilters.includes(f));
  let include = (_: string) => true;
  let extra = manual;
  if (shareFilters.length) {
    const shared = session.core.local
      ? new Set<string>()
      : await session.request(pending =>
          session.core.collections.shared(AbortSignal.any([signal, pending]))
        );
    signal.throwIfAborted();
    const picked = new Set(manual);
    include = id =>
      picked.has(id) ||
      shareFilters.every(f => shared.has(id) === (f.value === 'true'));
    if (!native.length)
      extra = [...session.workspace.docCollection.docs.keys()].filter(include);
  }
  let stop: (() => void) | undefined;
  try {
    return await bounded(() =>
      abortable(
        signal,
        new Promise<string[]>((resolve, reject) => {
          try {
            stop = session.core.collections.preview(
              native,
              extra,
              ids => resolve(ids.filter(include)),
              () => reject(unavailable())
            );
          } catch {
            reject(unavailable());
          }
        })
      )
    );
  } finally {
    stop?.();
  }
}

/** A fresh native match set for a host-selected collection. In particular,
 * do not authorize a note from a cached public-page list or title index. */
export async function freshCollectionMembers(
  session: AccessSession,
  id: string,
  signal: AbortSignal
) {
  const { state, manual } = snapshot(session, id);
  return nativePreview(session, state.filters, manual, signal);
}

export function collectionRules(data: DataContext, access: AccessContext) {
  return {
    async rules(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof cancel> = {}
    ): Promise<Rules> {
      id = parse(idSchema, id);
      const { signal } = parse(cancel, input);
      return withMetadata(
        data,
        access,
        ws,
        undefined,
        signal,
        async (session, docs, validate) => {
          await requireWorkspace(
            session,
            'Workspace_Organize_Read',
            'Workspace_Properties_Read'
          );
          const layout = await bounded(() =>
            abortable(session.signal, docs.propertyLayout())
          );
          await readyMetadata(session, docs, 0);
          validate();
          const { state } = snapshot(session, id);
          const guard = await filterAccess(
            session,
            checkFilters(state.filters, docs, layout, access, true)
          );
          try {
            validate();
            guard.check();
            if (snapshot(session, id).state.version !== state.version)
              throw stale();
            return state;
          } finally {
            guard.dispose();
          }
        }
      );
    },
    async updateRules(
      ws: WorkspaceInfo,
      expected: z.infer<typeof ref>,
      rules: Filter[],
      input: z.infer<typeof cancel> = {}
    ): Promise<Rules> {
      const { id, version } = parse(ref, expected);
      const filters = parse(expression, rules);
      const { signal } = parse(cancel, input);
      return withMetadata(
        data,
        access,
        ws,
        'workspace.write',
        signal,
        async (session, docs, validate) => {
          const layout = await bounded(() =>
            abortable(session.signal, docs.propertyLayout())
          );
          await requireWorkspace(
            session,
            'Workspace_Organize_Read',
            'Workspace_Properties_Read'
          );
          const existing = snapshot(session, id).state;
          const guard = await filterAccess(
            session,
            checkFilters(existing.filters, docs, layout, access, true),
            checkFilters(filters, docs, layout, access)
          );
          try {
            if (session.core.local)
              await authorizeShared(data, ws, session.signal);
            else {
              const answer = await session.request(async () =>
                data.binding.permission?.(
                  session.workspace,
                  'Doc_Update',
                  session.workspace.id,
                  'fresh'
                )
              );
              if (answer === false) throw denied();
              if (answer !== true)
                throw new PluginError(
                  'offline',
                  'Reconnect to confirm workspace access'
                );
            }
            await readyMetadata(session, docs, 0);
            validate();
            await guard.verify();
            validate();
            guard.check();
            if (!data.binding.canWriteWorkspace) throw denied();
            const { state } = snapshot(session, id);
            checkFilters(state.filters, docs, layout, access, true);
            if (state.version !== version) throw stale();
            checkFilters(filters, docs, layout, access);
            if (JSON.stringify(state.filters) === JSON.stringify(filters))
              return state;
            session.core.collections.setRules(id, filters);
            const result = snapshot(session, id).state;
            await whenSaved(data, session.workspace, []);
            await guard.verify();
            validate();
            guard.check();
            return result;
          } finally {
            guard.dispose();
          }
        }
      );
    },
    async preview(
      ws: WorkspaceInfo,
      id: string,
      rules: Filter[],
      input: z.infer<typeof page> = {}
    ) {
      id = parse(idSchema, id);
      const filters = parse(expression, rules);
      const { limit = 50, after, signal } = parse(page, input);
      return withMetadata(
        data,
        access,
        ws,
        undefined,
        signal,
        async (session, docs, validate) => {
          await requireWorkspace(
            session,
            'Workspace_Organize_Read',
            'Workspace_Properties_Read'
          );
          const layout = await bounded(() =>
            abortable(session.signal, docs.propertyLayout())
          );
          const guard = await filterAccess(
            session,
            checkFilters(filters, docs, layout, access)
          );
          const combined = guard.signal;
          try {
            let changed = false;
            const stop = docs.watchCatalog(() => {
              changed = true;
            });
            try {
              const { manual } = snapshot(session, id);
              const ids = await nativePreview(
                session,
                filters,
                manual,
                combined
              );
              const found = (id: string) =>
                validId(id) && visible(data, session.workspace, id);
              const candidates = [...new Set(ids)]
                .filter(id => (!after || id > after) && found(id))
                .sort();
              const items: string[] = [];
              for (
                let offset = 0;
                offset < candidates.length && items.length <= limit;
                offset += 100
              ) {
                combined.throwIfAborted();
                if (changed) throw stale();
                const batch = candidates.slice(offset, offset + 100);
                const allowed = await readableSubset(session, batch);
                items.push(
                  ...batch
                    .filter(id => allowed.has(id))
                    .slice(0, limit + 1 - items.length)
                );
              }
              await requireWorkspace(
                session,
                'Workspace_Organize_Read',
                'Workspace_Properties_Read'
              );
              const allowed = await readableSubset(session, items);
              await guard.verify();
              await readyMetadata(session, docs, 0);
              validate();
              guard.check();
              if (changed || items.some(id => !allowed.has(id) || !found(id)))
                throw stale();
              if (items.length > limit) {
                items.pop();
                return { items, nextAfter: items.at(-1) };
              }
              return { items };
            } finally {
              stop();
            }
          } finally {
            guard.dispose();
          }
        }
      );
    },
  };
}
