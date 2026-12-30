import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { affineWorkspace } from './affine-workspace';
import { address } from './database-cells-value';
import {
  discoveryLimit,
  discoverySchema,
  liveDatabase,
  staleDiscovery,
} from './database-discovery-model';
import { discoveryRows, prepareQuery } from './database-discovery-query';
import { readableSubset } from './doc-visibility';
import { recentSaves } from './doc-writes';
import { parse, PluginError } from './errors';
import { bounded } from './lifetime';
import { readNote } from './note-reader';
import { isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import { databaseCandidates, prioritizeNotes } from './search-query';
import type { WorkspaceInfo } from './workspace';

const key = z.string().refine(validId);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const page = options.extend({
  cursor: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const findOptions = page.extend({
  limit: z.number().int().min(1).max(16).optional(),
  docId: key.optional(),
});
const queryOptions = page.extend({
  columnIds: z.array(address.shape.columnId).min(1).max(32).optional(),
  filter: z.unknown().optional(),
});
type Candidate = { docId: string; blockId: string; position: number };
type Found = Candidate & { title: string; revision: number | undefined };
type Position =
  | { kind: 'find'; scope: string; only?: string; next: Candidate }
  | {
      kind: 'rows';
      scope: string;
      docId: string;
      blockId: string;
      revision: number | undefined;
      query: string;
      next: { position: number; anchor: string };
    };
type Run = {
  session: AccessSession;
  scope: string;
  visible: (id: string) => boolean;
  allowed: (ids: string[], final?: boolean) => Promise<Set<string>>;
  check: () => void;
};

function stamp(session: AccessSession, docId: string, context: AccessContext) {
  session.validate();
  return context.host.binding.documentRevision(docId);
}

export function databaseDiscoveryAPI(context: AccessContext) {
  const { binding } = context.host;
  const cursors = new Map<string, Position>();
  const scopeFor = revisionScope(context, 'notes.read', () => cursors.clear());
  function remember(position: Position) {
    if (cursors.size >= 64) {
      const oldest = cursors.keys().next();
      if (!oldest.done) cursors.delete(oldest.value);
    }
    const cursor = crypto.randomUUID();
    cursors.set(cursor, position);
    return cursor;
  }

  async function access<T>(
    ws: WorkspaceInfo,
    signal: AbortSignal | undefined,
    run: (access: Run) => Promise<T>
  ) {
    const stop = new AbortController();
    const pending = signal
      ? AbortSignal.any([signal, stop.signal])
      : stop.signal;
    const session = openAccess(context, ws, ['notes.read'], pending, true);
    const { workspace } = session;
    let generation = 0;
    let confirmed = -1;
    const notice = () => {
      generation++;
    };
    const offline = () =>
      stop.abort(
        new PluginError('offline', 'Reconnect to confirm database access')
      );
    const dispose = [
      binding.accessChanged.subscribe(notice),
      binding.changes.subscribe(change => {
        if (change.kind === 'access') notice();
      }),
    ];
    const visible = (id: string) =>
      binding.hasDocument(id) &&
      !workspace.docCollection.meta?.getDocMeta(id)?.trash &&
      !isDenied(binding, workspace, id);
    const check = () => {
      session.validate();
      if (generation !== confirmed) throw unavailable();
    };
    const allowed = async (ids: string[], final = false) => {
      session.validate();
      if (final && !session.core.local) {
        // Closed notes may have no editor subscriptions. Cover the last
        // access check, including the undisclosed continuation's anchor.
        for (const [index, id] of [...new Set(ids)].entries()) {
          dispose.push(
            session.core.access.watchDocumentAccess(
              id,
              notice,
              offline,
              offline,
              index === 0 ? notice : false
            )
          );
        }
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        const start = generation;
        if (!session.core.local) {
          const { access: snapshot } = scoped(
            session,
            await session.request(session.core.access.workspace)
          );
          if (
            !['Owner', 'Admin', 'Collaborator', 'External'].includes(
              snapshot?.role
            ) ||
            snapshot.permissions?.Workspace_Read !== true ||
            snapshot.permissions?.Workspace_Sync !== true
          )
            throw denied();
        }
        const permitted = await readableSubset(session, ids);
        session.validate();
        if (start === generation) {
          confirmed = start;
          return permitted;
        }
      }
      throw unavailable();
    };
    const timeout = setTimeout(
      () => stop.abort(new PluginError('timeout', 'Database query timed out')),
      30000
    );
    try {
      const scope = scopeFor(session);
      await allowed([]);
      const value = await run({ session, scope, visible, allowed, check });
      check();
      return value;
    } catch (error) {
      session.validate();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      clearTimeout(timeout);
      for (const close of dispose) close();
      session.dispose();
      stop.abort();
    }
  }

  async function find(
    workspace: WorkspaceInfo,
    input: z.infer<typeof findOptions> = {}
  ) {
    const ws = { id: workspace?.id };
    const {
      docId: only,
      signal,
      limit = 8,
      cursor,
    } = parse(findOptions, input);
    if (only) checkId(ws, only);
    return access(
      ws,
      signal,
      async ({ session, scope, visible, allowed, check }) => {
        const start = cursor ? cursors.get(cursor) : undefined;
        if (
          cursor &&
          (start?.kind !== 'find' ||
            start.scope !== scope ||
            start.only !== only)
        )
          throw staleDiscovery();
        const anchor = start?.kind === 'find' ? start.next : undefined;
        const worker = affineWorkspace(session.workspace).engine.indexer;
        if (!worker?.search$ || !worker.state$) throw unavailable();
        const index = databaseCandidates(worker, session.signal, only);
        const state = await bounded(index.status);
        let complete = state.complete;
        if (!anchor && !complete && state.limited) {
          const ids = (
            only ? [only] : recentSaves(context.entry.lifetime, binding.session)
          )
            .filter(visible)
            .slice(0, 8);
          const permitted = await allowed(ids);
          await prioritizeNotes(
            worker,
            ids.filter(id => permitted.has(id) && visible(id)),
            session.signal
          );
        }
        let skip = anchor?.position ?? 0;
        const found: Found[] = [];
        const seen = new Set<string>();
        let attempts = 0;
        while (found.length <= limit) {
          const { rows, more } = await bounded(() => index.batch(skip));
          session.validate();
          if (
            skip === anchor?.position &&
            (rows[0]?.docId !== anchor.docId ||
              rows[0]?.blockId !== anchor.blockId)
          )
            throw staleDiscovery();
          const candidates = rows.flatMap(
            ({ docId, blockId, matches, position }): Candidate[] => {
              if (
                !matches ||
                !validId(docId) ||
                !validId(blockId) ||
                docId === ws.id ||
                (only && docId !== only) ||
                !visible(docId)
              )
                return [];
              const identity = docId + ':' + blockId;
              if (seen.has(identity)) return [];
              seen.add(identity);
              return [{ docId, blockId, position }];
            }
          );
          const permitted = await allowed(
            candidates.map(candidate => candidate.docId)
          );
          for (const candidate of candidates) {
            const { docId, blockId } = candidate;
            if (!permitted.has(docId) || !visible(docId)) continue;
            if (++attempts > 64) throw discoveryLimit();
            try {
              const item = await readNote(
                context,
                session,
                ws,
                docId,
                async note => {
                  note.validate();
                  const { title } = liveDatabase(note.body, blockId);
                  return {
                    ...candidate,
                    title,
                    revision: stamp(session, docId, context),
                  };
                }
              );
              found.push(item);
              if (found.length > limit) break;
            } catch (error) {
              session.validate();
              if (!(error instanceof PluginError)) throw error;
              if (error.code === 'permission_denied') continue;
              if (
                error.code === 'not_found' ||
                error.code === 'not_downloaded'
              ) {
                complete = false;
                continue;
              }
              throw error;
            }
          }
          if (!more || found.length > limit) break;
          skip += rows.length;
          if (skip - (anchor?.position ?? 0) >= 4096) {
            complete = false;
            break;
          }
        }
        const current = await allowed(
          found.map(item => item.docId),
          true
        );
        check();
        // The extra verified item anchors the next page. Filtering it out
        // here could turn a partial result into an apparently final one.
        for (const { docId, revision } of found) {
          if (
            !current.has(docId) ||
            !visible(docId) ||
            stamp(session, docId, context) !== revision
          )
            throw staleDiscovery();
        }
        if (
          anchor &&
          (found[0]?.docId !== anchor.docId ||
            found[0]?.blockId !== anchor.blockId)
        )
          throw staleDiscovery();
        const items = found.slice(0, limit).map(({ docId, blockId, title }) => {
          const docTitle =
            session.workspace.docCollection.meta?.getDocMeta(docId)?.title ??
            '';
          if (typeof docTitle !== 'string' || docTitle.length > 4096)
            throw discoveryLimit();
          return { docId, blockId, title, docTitle };
        });
        const next = found[limit];
        if (!next) return { items, complete };
        const { docId, blockId, position } = next;
        return {
          items,
          complete,
          cursor: remember({
            kind: 'find',
            scope,
            only,
            next: { docId, blockId, position },
          }),
        };
      }
    );
  }

  async function inspect<T>(
    workspace: WorkspaceInfo,
    docId: string,
    block: string,
    signal: AbortSignal | undefined,
    run: (
      location: ReturnType<typeof liveDatabase>,
      scope: string,
      revision: number | undefined,
      check: () => void
    ) => Promise<() => T>
  ) {
    const ws = { id: workspace?.id };
    checkId(ws, docId);
    const blockId = parse(key, block);
    return access(
      ws,
      signal,
      async ({ session, scope, visible, allowed, check }) =>
        readNote(context, session, ws, docId, async note => {
          const revision = stamp(session, docId, context);
          const current = () => {
            note.validate();
            if (!visible(docId)) throw denied();
            if (stamp(session, docId, context) !== revision)
              throw staleDiscovery();
          };
          current();
          const result = await run(
            liveDatabase(note.body, blockId),
            scope,
            revision,
            current
          );
          if (!(await allowed([docId], true)).has(docId)) throw denied();
          check();
          current();
          // Allocate an opaque continuation only after this final check.
          return result();
        })
    );
  }

  return {
    find,
    async schema(
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      input: z.infer<typeof options> = {}
    ) {
      const { signal } = parse(options, input);
      return inspect(
        ws,
        docId,
        blockId,
        signal,
        async location => () => discoverySchema(location)
      );
    },
    async queryRows(
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      input: z.infer<typeof queryOptions> = {}
    ) {
      const {
        signal,
        cursor,
        columnIds = ['title'],
        filter,
        limit = 50,
      } = parse(queryOptions, input);
      const query = prepareQuery(columnIds, filter);
      return inspect(
        ws,
        docId,
        blockId,
        signal,
        async (location, scope, revision, check) => {
          const start = cursor ? cursors.get(cursor) : undefined;
          if (
            cursor &&
            (start?.kind !== 'rows' ||
              start.scope !== scope ||
              start.docId !== docId ||
              start.blockId !== blockId ||
              start.query !== query.query ||
              start.revision !== revision)
          )
            throw staleDiscovery();
          const { items, next } = await discoveryRows(
            location,
            query,
            limit,
            start?.kind === 'rows' ? start.next : undefined,
            check
          );
          return () =>
            next
              ? {
                  items,
                  cursor: remember({
                    kind: 'rows',
                    scope,
                    docId,
                    blockId,
                    revision,
                    query: query.query,
                    next,
                  }),
                }
              : { items };
        }
      );
    },
  };
}
