import { generateFractionalIndexingKeyBetween } from '@toeverything/infra';
import { z } from 'zod';

import type { AccessContext, AccessSession } from './access-session';
import type { CoreDocuments } from './core-documents';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import {
  readyMetadata,
  requireWorkspace,
  withMetadata,
} from './metadata-session';
import { visible } from './organisation-shared';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const target = z
  .object({
    kind: z.enum(['doc', 'tag', 'folder', 'collection']),
    targetId: z.string().refine(validId),
  })
  .strict();
const entry = target.extend({ version: z.string().min(1).max(128) });
const cancel = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const position = cancel
  .extend({ before: entry.optional(), after: entry.optional() })
  .refine(opts => !(opts.before && opts.after));
const pageOptions = cancel.extend({
  after: entry.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
type Target = z.infer<typeof target>;
type Entry = z.infer<typeof entry>;
type Position = z.infer<typeof position>;
type Personal = CoreDocuments['personalFavorites'];
type Row = ReturnType<Personal['rows']>[number];
const stale = () =>
  new PluginError('stale', 'Read the current favorites and try again');
const missing = () =>
  new PluginError('not_found', 'Favorite target is unavailable');
const matches = (item: Target) => (row: Row) =>
  item.kind === row.type && item.targetId === row.id;

function describe(
  personal: Personal,
  { type: kind, id: targetId }: Row
): Entry {
  const version = personal.version(kind, targetId);
  if (!version) throw stale();
  return { kind, targetId, version };
}

function existing(rows: Row[], personal: Personal, item: Entry) {
  const i = rows.findIndex(matches(item));
  if (i < 0 || describe(personal, rows[i]).version !== item.version)
    throw stale();
  return i;
}

// Check reachability from the root. Cycles, dangling parents and deleted
// targets stay in storage so they can be used again after a restore.
function localTargets(
  data: DataContext,
  session: AccessSession,
  docs: CoreDocuments
) {
  const tags = new Set(docs.tags().map(t => t.id));
  const collections = new Set(session.core.collections.list().map(c => c.id));
  const folders = new Map(
    session.core.folders
      .rows()
      .filter(f => f.type === 'folder')
      .map(f => [f.id, f.parentId])
  );
  return ({ kind, targetId: id }: Target) => {
    if (!validId(id)) return false;
    switch (kind) {
      case 'doc':
        return visible(data, session.workspace, id);
      case 'tag':
        return tags.has(id);
      case 'collection':
        return collections.has(id);
      case 'folder': {
        const seen = new Set<string>();
        let current: string | null | undefined = id;
        while (current) {
          if (!folders.has(current) || seen.has(current)) return false;
          seen.add(current);
          current = folders.get(current);
        }
        return true;
      }
    }
  };
}

const noteIds = (items: Target[]) =>
  items.flatMap(t => (t.kind === 'doc' ? [t.targetId] : []));

function nextIndex(
  rows: Row[],
  personal: Personal,
  { before, after }: Position
) {
  const anchor = before ?? after;
  const offset = anchor
    ? existing(rows, personal, anchor) + (after ? 1 : 0)
    : 0;
  const left = rows[offset - 1]?.index ?? null;
  const right = rows[offset]?.index ?? null;
  try {
    return generateFractionalIndexingKeyBetween(left, right);
  } catch {
    throw new PluginError('conflict', 'Reorder the tied favorites first');
  }
}

export function favoritesAPI(data: DataContext, access: AccessContext) {
  async function run<T>(
    ws: WorkspaceInfo,
    write: boolean,
    signal: AbortSignal | undefined,
    prepare: (
      session: AccessSession,
      personal: Personal,
      rows: Row[],
      found: (item: Target) => boolean
    ) => Promise<{
      targets: Target[];
      finish: () => { value: T; save?: boolean };
    }>
  ) {
    return withMetadata(
      data,
      access,
      ws,
      write ? 'favorites.write' : undefined,
      signal,
      async (session, docs, validate) => {
        const { core, workspace } = session;
        const personal = docs.personalFavorites;
        const cleanups: (() => void)[] = [];
        try {
          let changed = false;
          const invalidate = () => {
            changed = true;
          };
          cleanups.push(core.watch(invalidate));
          cleanups.push(docs.watchCatalog(invalidate));
          const found = localTargets(data, session, docs);
          const { finish, targets } = await prepare(
            session,
            personal,
            personal.rows(),
            found
          );
          await requireWorkspace(session, 'Workspace_Organize_Read');
          if (changed) throw stale();
          // Mode changes during startup also fire accessChanged. Check actual
          // targets again instead of rejecting an unrelated editor transition.
          const allowed = await readableSubset(session, noteIds(targets));
          if (changed) throw stale();
          await readyMetadata(session, docs, 0);
          // No yield between the last check and the synchronous native change.
          validate();
          if (changed) throw stale();
          if (
            targets.some(
              t => !found(t) || (t.kind === 'doc' && !allowed.has(t.targetId))
            )
          )
            throw write ? missing() : stale();
          const { value, save } = finish();
          if (save) {
            await whenSaved(data, workspace, []);
            session.validate();
          }
          return value;
        } finally {
          cleanups.forEach(stop => stop());
        }
      }
    );
  }

  function edit(
    ws: WorkspaceInfo,
    action: 'add',
    item: Target,
    opts: Position
  ): Promise<Entry>;
  function edit(
    ws: WorkspaceInfo,
    action: 'move',
    item: Entry,
    opts: Position
  ): Promise<Entry>;
  function edit(
    ws: WorkspaceInfo,
    action: 'remove',
    item: Entry,
    opts: Position
  ): Promise<'removed' | 'absent'>;
  async function edit(
    ws: WorkspaceInfo,
    action: 'add' | 'move' | 'remove',
    item: Target | Entry,
    opts: Position
  ) {
    const anchor = opts.before ?? opts.after;
    if (
      action === 'move' &&
      (!anchor ||
        (anchor.kind === item.kind && anchor.targetId === item.targetId))
    )
      throw new PluginError(
        'invalid',
        'Choose a different favorite to position this item'
      );
    return run<Entry | 'removed' | 'absent'>(
      ws,
      true,
      opts.signal,
      async (_session, personal, rows) => ({
        targets: anchor ? [item, anchor] : [item],
        finish: () => {
          const prior = rows.find(matches(item));
          if (action === 'remove' && !prior) return { value: 'absent' };
          if ('version' in item) existing(rows, personal, item);
          if (anchor) existing(rows, personal, anchor);
          if (action === 'add' && prior)
            return { value: describe(personal, prior) };
          const { kind, targetId } = item;
          if (action === 'remove') {
            personal.remove(kind, targetId);
            return { value: 'removed', save: true };
          }
          const index = nextIndex(
            rows.filter(row => row !== prior),
            personal,
            opts
          );
          personal[action](kind, targetId, index);
          return {
            value: describe(personal, { type: kind, id: targetId, index }),
            save: true,
          };
        },
      })
    );
  }

  return {
    async page(ws: WorkspaceInfo, input: z.infer<typeof pageOptions> = {}) {
      const { after, limit = 50, signal } = parse(pageOptions, input);
      return run(ws, false, signal, async (session, personal, rows, found) => {
        const start = after ? existing(rows, personal, after) + 1 : 0;
        const items: Entry[] = [];
        for (
          let i = start;
          i < rows.length && items.length <= limit;
          i += 100
        ) {
          const candidates = rows
            .slice(i, i + 100)
            .filter(({ type: kind, id: targetId }) =>
              found({ kind, targetId })
            );
          const allowed = await readableSubset(
            session,
            candidates.flatMap(row => (row.type === 'doc' ? [row.id] : []))
          );
          for (const row of candidates) {
            if (row.type === 'doc' && !allowed.has(row.id)) continue;
            items.push(describe(personal, row));
            if (items.length > limit) break;
          }
        }
        const targets = after ? [...items, after] : [...items];
        const more = items.length > limit;
        if (more) items.pop();
        return {
          targets,
          finish: () => ({
            value: more ? { items, nextAfter: items.at(-1) } : { items },
          }),
        };
      });
    },
    async add(ws: WorkspaceInfo, item: Target, options: Position = {}) {
      return edit(
        ws,
        'add',
        parse(z.union([target, entry]), item),
        parse(position, options)
      );
    },
    async move(ws: WorkspaceInfo, item: Entry, options: Position) {
      return edit(ws, 'move', parse(entry, item), parse(position, options));
    },
    async remove(
      ws: WorkspaceInfo,
      item: Entry,
      options: z.infer<typeof cancel> = {}
    ) {
      return edit(ws, 'remove', parse(entry, item), parse(cancel, options));
    },
  };
}
