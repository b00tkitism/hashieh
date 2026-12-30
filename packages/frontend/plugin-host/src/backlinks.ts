import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { affineWorkspace } from './affine-workspace';
import { revealLocation } from './backlink-navigation';
import { showBacklinks } from './backlink-panel';
import { missingLink, sourceLocation } from './backlink-source';
import { readableSubset } from './doc-visibility';
import { recentSaves } from './doc-writes';
import { parse, PluginError } from './errors';
import { awaitTables, bounded } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { readNote } from './note-reader';
import { assertReadable, isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import { incoming, prioritizeNotes } from './search-query';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const listing = options.extend({
  limit: z.number().int().min(1).max(50).optional(),
  after: z.string().uuid().optional(),
});
const source = z.object({
  docId: z.string().refine(validId),
  blockId: z.string().refine(validId),
});
type Row = Awaited<
  ReturnType<ReturnType<typeof incoming>['batch']>
>['rows'][number];
export type Backlink = {
  docId: string;
  blockId: string;
  title: string;
  preview: string;
  kind: 'row' | 'cell' | 'link' | 'card' | 'embed';
  mode: 'page' | 'edgeless';
  databaseId?: string;
};
export type BacklinkPage = {
  items: Backlink[];
  complete: boolean;
  nextAfter?: string;
};
type Position = {
  scope: string;
  target: string;
  skip: number;
  docId: string;
  blockId: string;
};
const label = (value: unknown) =>
  typeof value === 'string'
    ? value
        .slice(0, 512)
        .replace(/[\ud800-\udbff]$/, '')
        .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
        .trim()
    : '';

function preview(
  row: Row,
  docId: string,
  blockId: string,
  title: string | undefined
): Backlink {
  let data: { displayMode?: unknown; databaseName?: unknown } | null = null;
  if (row.additional && row.additional.length <= 16384) {
    try {
      data = JSON.parse(row.additional);
    } catch {
      /* No optional metadata. */
    }
  }
  const database = row.flavour === 'affine:database';
  const inDatabase =
    row.parentFlavour === 'affine:database' && validId(row.parentBlockId);
  const databaseId = database
    ? blockId
    : inDatabase
      ? row.parentBlockId
      : undefined;
  const kind = inDatabase
    ? 'row'
    : database || row.flavour === 'affine:table'
      ? 'cell'
      : row.flavour === 'affine:embed-linked-doc'
        ? 'card'
        : row.flavour === 'affine:embed-synced-doc'
          ? 'embed'
          : 'link';
  return {
    docId,
    blockId,
    kind,
    mode: data?.displayMode === 'edgeless' ? 'edgeless' : 'page',
    title: label(title),
    preview: databaseId
      ? label(data?.databaseName)
      : row.flavour === 'affine:table'
        ? ''
        : label(row.content),
    ...(databaseId ? { databaseId } : {}),
  };
}

export function backlinksAPI(context: AccessContext) {
  const { binding } = context.host;
  const scopeFor = revisionScope(context, 'notes.read');
  const cursors = new Map<string, Position>();
  function visible(session: AccessSession, id: string) {
    return binding.hasDocument(id) && !isDenied(binding, session.workspace, id);
  }
  function checkTarget(session: AccessSession, id: string) {
    session.validate();
    assertReadable(binding, session.workspace, id);
    if (!binding.hasDocument(id))
      throw new PluginError('not_found', 'Note unavailable');
  }
  async function allowed(
    session: AccessSession,
    target: string,
    ids: string[]
  ) {
    checkTarget(session, target);
    await requireWorkspace(session);
    const permitted = await readableSubset(session, [target, ...ids]);
    checkTarget(session, target);
    if (!permitted.has(target)) throw denied();
    return permitted;
  }
  async function page(
    ws: WorkspaceInfo,
    target: string,
    opts: z.infer<typeof listing> = {}
  ): Promise<BacklinkPage> {
    checkId(ws, target);
    const { signal, after, limit = 20 } = parse(listing, opts);
    const session = openAccess(context, ws, ['notes.read'], signal, true);
    const stop = new AbortController();
    try {
      const scope = scopeFor(session);
      const start = after ? cursors.get(after) : undefined;
      if (after && (!start || start.scope !== scope || start.target !== target))
        throw missingLink();
      const worker = affineWorkspace(session.workspace).engine.indexer;
      const index = incoming(
        worker,
        target,
        AbortSignal.any([session.signal, stop.signal])
      );
      let skip = start?.skip ?? 0;
      const items: Backlink[] = [];
      let next: Position | undefined;
      await allowed(session, target, []);
      const { complete, limited } = await bounded(index.status);
      if (!start && !session.core.local && limited && !complete) {
        const recent = recentSaves(context.entry.lifetime, binding.session);
        let suggested: Array<string | undefined> = [];
        try {
          suggested = await bounded(index.candidates, 1500);
        } catch {
          session.validate();
        }
        const ids = [...new Set([...recent, ...suggested])].filter(
          (id): id is string =>
            validId(id) && id !== ws.id && id !== target && visible(session, id)
        );
        if (ids.length) {
          const permitted = await allowed(session, target, ids);
          await prioritizeNotes(
            worker,
            ids.filter(id => permitted.has(id) && visible(session, id)),
            session.signal
          );
          session.validate();
        }
      }
      while (!next) {
        const { rows, more } = await bounded(() => index.batch(skip));
        checkTarget(session, target);
        if (
          skip === start?.skip &&
          (rows[0]?.docId !== start.docId || rows[0]?.blockId !== start.blockId)
        )
          throw missingLink();
        const seen = new Set(
          items.map(item => item.docId + ':' + item.blockId)
        );
        const candidates = rows.flatMap(row => {
          const { docId, blockId } = row;
          if (
            !row.matches ||
            !validId(docId) ||
            !validId(blockId) ||
            docId === target ||
            docId === ws.id ||
            !visible(session, docId)
          )
            return [];
          const key = docId + ':' + blockId;
          if (seen.has(key)) return [];
          seen.add(key);
          return [{ row, docId, blockId }];
        });
        const permitted = await allowed(
          session,
          target,
          candidates.map(x => x.docId)
        );
        for (const { row, docId, blockId } of candidates) {
          if (!permitted.has(docId) || !visible(session, docId)) continue;
          if (items.length === limit) {
            next = {
              scope,
              target,
              skip: row.position,
              docId,
              blockId,
            };
            break;
          }
          const title =
            session.workspace.docCollection.meta?.getDocMeta(docId)?.title;
          items.push(preview(row, docId, blockId, title));
        }
        if (!more || !rows.length) break;
        skip += rows.length;
      }
      // Reauthorize the whole page, including its continuation, after the last
      // asynchronous step. A cursor reveals nothing about skipped index rows.
      const ids = items.map(x => x.docId);
      if (next) ids.push(next.docId);
      const current = await allowed(session, target, ids);
      session.validate();
      const active = (id: string) => current.has(id) && visible(session, id);
      const result: BacklinkPage = {
        items: items.filter(link => active(link.docId)),
        complete,
      };
      if (next) {
        if (!active(next.docId)) throw missingLink();
        const key = crypto.randomUUID();
        if (cursors.size >= 128) {
          const oldest = cursors.keys().next();
          if (!oldest.done) cursors.delete(oldest.value);
        }
        cursors.set(key, next);
        result.nextAfter = key;
      }
      return result;
    } catch (error) {
      session.validate();
      if (error instanceof PluginError) throw error;
      throw new PluginError('unavailable', 'Backlinks unavailable');
    } finally {
      stop.abort();
      session.dispose();
    }
  }
  async function open(
    ws: WorkspaceInfo,
    target: string,
    link: z.infer<typeof source>,
    opts: z.infer<typeof options> = {}
  ) {
    checkId(ws, target);
    const { docId, blockId } = parse(source, link);
    checkId(ws, docId);
    if (docId === target) throw missingLink();
    const session = openAccess(
      context,
      ws,
      ['notes.read'],
      parse(options, opts).signal,
      true
    );
    try {
      if (!binding.openDoc) throw unavailable();
      if (binding.waitForNavigation)
        await awaitTables(session.signal, binding.waitForNavigation);
      if (!(await allowed(session, target, [docId])).has(docId)) throw denied();
      await readNote(context, session, ws, docId, async note => {
        if (!(await allowed(session, target, [docId])).has(docId))
          throw denied();
        note.validate();
        checkTarget(session, target);
        await revealLocation(
          binding,
          note,
          () => sourceLocation(note.body, target, blockId),
          session.signal,
          () => {
            checkTarget(session, target);
          },
          async () => {
            if (!(await allowed(session, target, [docId])).has(docId))
              throw denied();
          }
        );
      });
    } finally {
      session.dispose();
    }
  }
  return { page, open, show: showBacklinks(context, { page, open, allowed }) };
}
