import { z } from 'zod';

import {
  type AccessContext,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { affineWorkspace } from './affine-workspace';
import { readableSubset } from './doc-visibility';
import { recentSaves } from './doc-writes';
import { parse, PluginError } from './errors';
import { abortable, awaitTables, bounded } from './lifetime';
import { requireWorkspace } from './metadata-session';
import type { Options } from './plugin';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import {
  batteryLimited,
  prioritizeNotes,
  type SearchHit,
  type SearchOptions,
  type SearchPage,
} from './search-query';
import type { WorkspaceInfo } from './workspace';

const criteria = z
  .object({
    prefer: z.literal('combined'),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().uuid().optional(),
    docIds: z.array(z.string().refine(validId)).max(500).optional(),
    flavours: z.array(z.string().min(1).max(200)).max(80).optional(),
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();
const term = z
  .string()
  .min(1)
  .max(1024)
  .refine(value => !!value.trim());
type Source = 'local' | 'remote';
type Position = {
  // Empty string starts a source, undefined ends it.
  local?: string;
  remote?: string;
  first: Source;
  unavailable?: Source;
  seen: Set<string>;
};
type Cursor = { key: string; position: Position; close: () => void };
const stale = () => new PluginError('stale', 'Start this search again');

/** Merge direct hits on the device. Never serialize a local result, snippet
 * or extension's content-provider reply into a remote search request. */
export function combinedSearch(
  context: AccessContext,
  search: Options['search']
) {
  const { host, entry } = context;
  const { binding } = host;
  const scope = revisionScope(context, 'notes.read');
  const pages = new Map<string, Cursor>();
  return async (
    ws: WorkspaceInfo,
    text: string,
    input: SearchOptions
  ): Promise<SearchPage> => {
    const { cursor, signal, limit, docIds, flavours } = parse(criteria, input);
    const query = parse(term, text);
    const session = openAccess(context, ws, ['notes.read'], signal, true);
    try {
      if (!search) throw unavailable();
      const key = JSON.stringify([scope(session), query, docIds, flavours]);
      const old = cursor ? pages.get(cursor) : undefined;
      if (cursor && (!old || old.key !== key)) throw stale();
      const position: Position = old
        ? { ...old.position, seen: new Set(old.position.seen) }
        : {
            local: '',
            remote: session.core.local ? undefined : '',
            first: 'local',
            seen: new Set(),
          };
      const visible = (id: string) =>
        binding.hasDocument(id) && !isDenied(binding, session.workspace, id);
      const items: SearchHit[] = [];
      let indexing = false;
      let extra: string | undefined;
      await awaitTables(session.signal, async pending => {
        await requireWorkspace(session);
        pending.throwIfAborted();
        const prioritize = async (signal: AbortSignal) => {
          const recent = recentSaves(entry.lifetime, binding.session).filter(
            id =>
              id !== ws.id && visible(id) && (!docIds || docIds.includes(id))
          );
          if (recent.length === 0) return;
          const indexer = affineWorkspace(session.workspace).engine.indexer;
          if (!(await batteryLimited(indexer, signal))) return;
          const allowed = await readableSubset(session, recent);
          await prioritizeNotes(
            indexer,
            recent.filter(id => allowed.has(id) && visible(id)),
            signal
          );
          session.validate();
        };
        const read = async (source: Source) => {
          const at = position[source];
          if (at === undefined) return;
          const options = {
            prefer: source,
            limit: Math.min(100, Math.max(16, limit + 1)),
            docIds,
            flavours,
            ...(at ? { cursor: at } : {}),
          };
          let page;
          const deadline = new AbortController();
          const signal = AbortSignal.any([pending, deadline.signal]);
          try {
            page = await bounded(async () => {
              if (source === 'local' && !session.core.local && !cursor && !at) {
                await prioritize(signal);
              }
              signal.throwIfAborted();
              return abortable(
                signal,
                search(ws, query, options, signal, 'direct')
              );
            }, 5000);
          } catch {
            pending.throwIfAborted();
            session.validate();
            // Report a missing index explicitly. A mid-query failure cannot
            // discard one side of a continuation.
            if (cursor || at || session.core.local || position.unavailable)
              throw unavailable();
            position.unavailable = source;
            position[source] = undefined;
            return;
          } finally {
            deadline.abort();
          }
          if (page.cursor === at) throw unavailable();
          indexing ||= page.indexing;
          return page;
        };
        let rounds = 0;
        while (position.local !== undefined || position.remote !== undefined) {
          if (++rounds > 625)
            throw new PluginError('limit', 'Narrow this search');
          pending.throwIfAborted();
          session.validate();
          const both = await Promise.all([read('local'), read('remote')]);
          const [device, server] = both;
          const ids = both.flatMap(
            page => page?.items.map(hit => hit.docId) ?? []
          );
          const allowed = await readableSubset(session, ids.filter(visible));
          const order: Source[] =
            position.first === 'local'
              ? ['local', 'remote']
              : ['remote', 'local'];
          const rows = {
            local: device?.items ?? [],
            remote: server?.items ?? [],
          };
          for (
            let index = 0;
            index < Math.max(rows.local.length, rows.remote.length);
            index++
          ) {
            for (const source of order) {
              const hit = rows[source][index];
              if (
                !hit ||
                !allowed.has(hit.docId) ||
                !visible(hit.docId) ||
                position.seen.has(hit.docId)
              )
                continue;
              if (items.length === limit) {
                extra = hit.docId;
                position.first = source;
                break;
              }
              position.seen.add(hit.docId);
              items.push(hit);
            }
            if (extra) break;
          }
          // Retain only positions and IDs. A partially consumed batch is
          // queried again, so snippets never outlive a permission check.
          if (extra) break;
          position.local = device?.cursor;
          position.remote = server?.cursor;
        }
        await requireWorkspace(session);
        const shown = items.map(hit => hit.docId);
        if (extra) shown.push(extra);
        const permitted = await readableSubset(session, shown);
        if (shown.some(id => !permitted.has(id) || !visible(id))) throw stale();
      });
      session.validate();
      if (cursor && pages.get(cursor) !== old) throw stale();
      if (extra && position.seen.size >= 10000)
        throw new PluginError('limit', 'Narrow this search');
      old?.close();
      let next: string | undefined;
      if (extra) {
        if (pages.size >= 8) pages.values().next().value?.close();
        const id = crypto.randomUUID();
        const stop = new AbortController();
        const close = () => stop.abort();
        const until = AbortSignal.any([
          stop.signal,
          binding.session,
          entry.lifetime.signal,
          host.grants.signal(entry, 'notes.read'),
        ]);
        const off = session.core.access.watchAccount(close);
        if (until.aborted) {
          off();
          throw stale();
        }
        const timer = setTimeout(close, 120000);
        until.addEventListener(
          'abort',
          () => {
            pages.delete(id);
            clearTimeout(timer);
            off();
          },
          { once: true }
        );
        pages.set(id, { key, position, close });
        next = id;
      }
      return {
        items,
        indexing,
        ...(next ? { cursor: next } : {}),
        ...(position.unavailable ? { unavailable: position.unavailable } : {}),
      };
    } finally {
      session.dispose();
    }
  };
}
