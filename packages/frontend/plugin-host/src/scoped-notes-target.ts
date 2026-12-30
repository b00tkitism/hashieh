import { unavailable } from './access-session';
import { freshCollectionMembers } from './collection-rules';
import { stale } from './confirmed-change';
import type { FolderRow } from './core-organisation';
import { documentCatalog } from './doc-catalog';
import { readableSubset } from './doc-visibility';
import { services } from './doc-writes';
import { parse, PluginError } from './errors';
import { abortable, awaitTables, bounded } from './lifetime';
import { readyMetadata, requireWorkspace } from './metadata-session';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import {
  noScope,
  type NoteAction,
  type NoteLabel,
  pageOptions,
  type ScopeOptions,
  type ScopeReview,
  type ScopeSession,
  tooMany,
} from './scoped-notes-model';
import { guardedNoteLabels } from './shared-controls-targets';

const selectionSize = 20;
const maxScopedNotes = 1000;
const maxContainers = 10_000;
const maxNodes = 50_000;
const maxPages = 128;
const pageSize = 12;
const clean = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');

function folderDocs(rows: FolderRow[], target: NoteLabel) {
  const children = new Map<string, FolderRow[]>();
  if (rows.length > maxNodes) throw tooMany();
  const root = rows.find(row => row.id === target.id && row.type === 'folder');
  if (!root || clean(root.data) !== target.label) throw stale();
  for (const row of rows) {
    if (!row.parentId) continue;
    let group = children.get(row.parentId);
    if (!group) children.set(row.parentId, (group = []));
    group.push(row);
  }
  const ids = new Set<string>();
  const pending = [target.id];
  const seen = new Set<string>();
  for (const id of pending) {
    if (seen.has(id)) throw unavailable();
    seen.add(id);
    for (const row of children.get(id) ?? []) {
      if (row.type === 'folder') pending.push(row.id);
      if (row.type === 'doc') ids.add(row.data);
    }
    if (ids.size > maxScopedNotes) throw tooMany();
  }
  return ids;
}

/** One host-selected, short-lived native target. A folder follows physical
 * subfolders and direct links only. The native collection live query supplies
 * rule membership. The original upper bound never expands with later edits. */
export function scopeTarget(flow: ScopeSession) {
  const {
    session,
    workspace,
    signal,
    access,
    ws,
    panel,
    input,
    active,
    track,
    validate,
  } = flow;
  const { core, binding } = session;
  const docs = services({ binding }, workspace);
  const scope = input.scope;
  const organized = scope === 'folder' || scope === 'collection';
  const actions = new Set(input.actions);
  const cursors = new Map<string, string>();
  let members: Set<string> | undefined;
  let target: NoteLabel | undefined;
  let collectionIds: Set<string> | undefined;
  let freshIds: Set<string> | undefined;
  const indexed = (filter: { type: string; key: string }) =>
    filter.type === 'system' &&
    (filter.key === 'title' || filter.key === 'shared');
  let collectionRules: ReturnType<typeof core.collections.rules>;
  const liveRules = (id: string) => {
    const rules = core.collections.rules(id);
    if (
      !rules ||
      (collectionRules && collectionRules.version !== rules.version)
    )
      throw stale();
    // A missing tag can otherwise turn a negative rule into every document.
    const tags = new Set(docs.tags().map(tag => tag.id));
    for (const filter of rules.filters)
      if (
        filter.key === 'tags' &&
        filter.value &&
        filter.value.split(',').some(id => !tags.has(id))
      )
        throw unavailable();
    return rules;
  };
  const catalog = documentCatalog(access);
  const close = () => flow.close(noScope());

  const containers = (): NoteLabel[] => {
    const rows =
      scope === 'folder'
        ? core.folders
            .rows()
            .filter(row => row.type === 'folder')
            .map(row => ({ id: row.id, label: clean(row.data) }))
        : core.collections
            .list()
            .map(row => ({ id: row.id, label: clean(row.name) }));
    if (rows.length > maxContainers) throw tooMany();
    if (
      rows.some(
        row => !row.id || row.id.length > 512 || row.label.length > 1024
      ) ||
      new Set(rows.map(row => row.id)).size !== rows.length
    )
      throw unavailable();
    return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  };
  const membership = () => {
    if (!organized || !target) return;
    if (scope === 'folder') return folderDocs(core.folders.rows(), target);
    const collection = core.collections
      .list()
      .find(row => row.id === target?.id);
    if (!collection || clean(collection.name) !== target.label) throw stale();
    const live = liveRules(target.id);
    // Even manual links must pass the native trash and empty-journal filters.
    // The pinned query uses the original allow list. Subtract any removals,
    // including manual overrides of a rule, before consulting its results.
    if (!collectionIds || !collectionRules) return;
    const manual = new Set(live.manual);
    const removed = new Set(
      collectionRules.manual.filter(id => !manual.has(id))
    );
    return new Set(
      [...collectionIds].filter(
        id => !removed.has(id) && (!freshIds || freshIds.has(id))
      )
    );
  };
  const valid = () => {
    validate();
    const current = membership();
    if (current && members) {
      for (const id of members)
        if (!current.has(id)) {
          close();
          throw noScope();
        }
    }
  };
  const changed = () => {
    try {
      valid();
    } catch {
      close();
    }
  };
  const refreshMembership = async (caller: AbortSignal) => {
    valid();
    if (!target || !collectionRules?.filters.some(indexed)) return;
    if (collectionRules.filters.some(rule => rule.key === 'shared'))
      access.check('links.read');
    const ids = await abortable(
      caller,
      freshCollectionMembers(session, target.id, caller)
    );
    if (ids.length > maxScopedNotes) throw tooMany();
    if (members && [...members].some(id => !ids.includes(id))) {
      close();
      throw noScope();
    }
    freshIds = new Set(ids);
    valid();
  };
  const requireCurrent = async (caller: AbortSignal) => {
    valid();
    await abortable(
      caller,
      requireWorkspace(
        session,
        ...(organized ? ['Workspace_Organize_Read'] : [])
      )
    );
    await abortable(caller, readyMetadata(session, docs, 5000));
    valid();
  };
  const check = (id: string, action: NoteAction = 'read') => {
    valid();
    if (
      !actions.has(action) ||
      !validId(id) ||
      id === ws.id ||
      (members && !members.has(id))
    )
      throw noScope();
  };
  const accessible = (id: string) =>
    validId(id) &&
    id !== ws.id &&
    binding.hasDocument(id) &&
    !isDenied(binding, workspace, id);
  const page = async (
    after: string | undefined,
    limit: number,
    caller: AbortSignal
  ) => {
    await requireCurrent(caller);
    if (!members) {
      const result = await catalog(ws, { signal: caller, limit, after });
      if (result.status !== 'ready')
        throw new PluginError(
          result.reason === 'offline' ? 'offline' : 'busy',
          'Wait for the note catalog'
        );
      return {
        ids: result.items.map(row => row.id),
        nextAfter: result.nextAfter,
      };
    }
    const ids = [...members]
      .filter(id => (!after || id > after) && accessible(id))
      .sort();
    const visible: string[] = [];
    for (let i = 0; i < ids.length && visible.length <= limit; i += 100) {
      const part = ids.slice(i, i + 100);
      const allowed = await abortable(caller, readableSubset(session, part));
      valid();
      visible.push(...part.filter(id => allowed.has(id)));
    }
    const chunk = visible.slice(0, limit);
    return {
      ids: chunk,
      nextAfter: visible.length > limit ? chunk.at(-1) : undefined,
    };
  };

  const select = async (review: ScopeReview) => {
    if (!core.local)
      await session.request(
        async () =>
          new Promise<void>(ready => {
            track(
              core.access.watchAccess(
                'workspace.members.changed',
                close,
                close,
                { ready, offline: close, quotaChanged: () => {} }
              )
            );
          })
      );
    await awaitTables(signal, async pending => {
      await Promise.all([core.ready(pending), docs.ready(pending)]);
    });
    await requireCurrent(signal);
    flow.captureWorkspace();
    if (scope === 'workspace') return [];
    if (scope === 'current') {
      if (!active || !accessible(active)) throw noScope();
      members = new Set([active]);
    } else {
      const answer = await abortable(
        signal,
        review.select({
          ...panel,
          async load(after, caller) {
            if (organized) {
              await requireCurrent(caller);
              const rows = containers().filter(row => !after || row.id > after);
              const items = rows.slice(0, pageSize);
              return {
                items,
                nextAfter:
                  rows.length > pageSize ? items.at(-1)?.id : undefined,
              };
            }
            const { ids, nextAfter } = await page(after, pageSize, caller);
            const labels = await guardedNoteLabels(
              access,
              session,
              ids,
              caller
            );
            return { ...labels, nextAfter };
          },
        })
      );
      validate();
      if (answer === null) return null;
      if (answer.length < 1 || answer.length > (organized ? 1 : selectionSize))
        throw tooMany();
      if (!organized) {
        members = new Set(answer.map(row => row.id));
        if (
          members.size !== answer.length ||
          answer.some(row => !accessible(row.id))
        )
          throw noScope();
        return answer;
      }
      target = containers().find(
        row => row.id === answer[0].id && row.label === answer[0].label
      );
      if (!target) throw stale();
      if (scope === 'collection') {
        const first = Promise.withResolvers<void>();
        collectionRules = liveRules(target.id);
        if (collectionRules.filters.some(rule => rule.key === 'shared')) {
          access.check('links.read');
          const grant = access.host.grants.signal(access.entry, 'links.read');
          grant.throwIfAborted();
          grant.addEventListener('abort', close, { once: true });
          track(() => grant.removeEventListener('abort', close));
        }
        await refreshMembership(signal);
        // Keep a synchronous watcher for all other filters, even in a mixed
        // rule. Shared status and title use the fresh path during each use.
        const filters = collectionRules.filters.filter(
          filter => !indexed(filter)
        );
        const watch = core.collections.preview(
          filters,
          !filters.length && freshIds ? [...freshIds] : collectionRules.manual,
          ids => {
            if (ids.length > maxScopedNotes) {
              first.reject(tooMany());
              close();
              return;
            }
            collectionIds = new Set(ids);
            first.resolve();
            changed();
          },
          () => {
            first.reject(unavailable());
            close();
          },
          true
        );
        track(watch);
        await abortable(
          signal,
          bounded(() => first.promise, 10000)
        );
      }
      const candidates = membership();
      if (!candidates) throw unavailable();
      if (candidates.size > maxScopedNotes) throw tooMany();
      const available = [...candidates].filter(accessible);
      members = await readableSubset(session, available);
      if (!members.size)
        throw new PluginError('not_found', 'No notes available');
      track(core.watch(changed));
      valid();
    }
    return [];
  };

  const approve = async (review: ScopeReview) => {
    const chosen = await select(review);
    if (chosen === null) return false;
    track(
      binding.changes.subscribe(change => {
        if (
          members?.has(change.docId) &&
          [
            'access',
            'trashed',
            'deleted',
            'replaced',
            'created',
            'restored',
          ].includes(change.kind)
        )
          close();
      })
    );
    const ids = members ? [...members].sort() : [];
    const labels = await guardedNoteLabels(
      access,
      session,
      ids.slice(0, selectionSize),
      signal
    );
    try {
      labels.validate();
      if (
        chosen.some(
          row =>
            !labels.items.some(
              item => item.id === row.id && item.label === row.label
            )
        )
      )
        throw stale();
      await requireCurrent(signal);
      const during = AbortSignal.any([signal, labels.signal]);
      await refreshMembership(during);
      const allowed = await abortable(
        during,
        review.approve({
          ...panel,
          signal: during,
          notes: labels.items,
          sample: ids.length > selectionSize,
          target,
        })
      );
      if (allowed !== true) return false;
      await requireCurrent(during);
      await refreshMembership(during);
      labels.validate();
      valid();
      return true;
    } finally {
      labels.dispose();
    }
  };

  const list = async (
    raw: ScopeOptions & { after?: string; limit?: number } = {}
  ) => {
    const { after, limit, signal: caller } = parse(pageOptions, raw);
    const during = caller ? AbortSignal.any([signal, caller]) : signal;
    during.throwIfAborted();
    const from = after && cursors.get(after);
    if (after && !from) throw stale();
    const { ids, nextAfter } = await page(from, limit, during);
    const labels = await guardedNoteLabels(access, session, ids, during);
    try {
      await refreshMembership(AbortSignal.any([during, labels.signal]));
      labels.validate();
      valid();
      during.throwIfAborted();
      let next: string | undefined;
      if (nextAfter) {
        next = crypto.randomUUID();
        if (cursors.size >= maxPages)
          cursors.delete(cursors.keys().next().value ?? '');
        cursors.set(next, nextAfter);
      }
      return {
        items: labels.items.map(row => ({
          workspaceId: ws.id,
          id: row.id,
          title: row.label,
        })),
        ...(next && { next }),
      };
    } finally {
      labels.dispose();
    }
  };
  return { check, approve, list, requireCurrent, refreshMembership };
}
export type ScopeTarget = ReturnType<typeof scopeTarget>;
