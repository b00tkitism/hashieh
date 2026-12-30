import { z } from 'zod';

import {
  type AccessContext,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { parse } from './errors';
import { type ReadableNote, readNote } from './note-reader';
import { heading, outlineChanged, outlineIndex } from './outline-index';
import { pageView, revealSection, visibleHeading } from './outline-view';
import { watchHeadings } from './outline-watch';
import { checkId, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const ref = z.object({
  id: z.string().refine(validId),
  version: z.string().min(1).max(128),
});
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const listing = options.extend({
  limit: z.number().int().min(1).max(100).optional(),
  after: ref.optional(),
});
type Outline = ReturnType<typeof outlineIndex> & {
  revision: number;
  version: string;
  scope: string;
};

export function outlineAPI(context: AccessContext) {
  const { binding } = context.host;
  const revisionScopeFor = revisionScope(context, 'notes.read');
  // A closed note can be evicted between pages. Its observed lifetime
  // outlives temporary Y.Docs. Retain the opaque version, not the index.
  const tickets = new WeakMap<
    object,
    Pick<Outline, 'scope' | 'revision' | 'version'>
  >();
  const indices = new WeakMap<ReadableNote['body'], Outline>();
  async function run<T>(
    ws: WorkspaceInfo,
    id: string,
    signal: AbortSignal | undefined,
    work: (
      note: ReadableNote,
      index: Outline,
      signal: AbortSignal
    ) => T | Promise<T>
  ) {
    checkId(ws, id);
    const session = openAccess(context, ws, ['notes.read'], signal, true);
    try {
      return await readNote(context, session, ws, id, note => {
        note.validate();
        const scope = revisionScopeFor(session);
        const revision = binding.documentRevision(id);
        if (revision === undefined) throw unavailable();
        let data = indices.get(note.body);
        if (data?.scope !== scope || data.revision !== revision) {
          const record = session.workspace.docCollection.docs.get(id);
          if (!record) throw unavailable();
          let ticket = tickets.get(record);
          if (ticket?.revision !== revision || ticket.scope !== scope) {
            ticket = { scope, revision, version: crypto.randomUUID() };
            tickets.set(record, ticket);
          }
          data = { ...outlineIndex(note.body), ...ticket };
          indices.set(note.body, data);
        }
        return work(note, data, session.signal);
      });
    } finally {
      session.dispose();
    }
  }
  function position(index: Outline, expected: z.infer<typeof ref>) {
    const value = index.positions.get(expected.id);
    if (expected.version !== index.version || value === undefined)
      throw outlineChanged();
    return value;
  }
  const current = async (
    ws: WorkspaceInfo,
    id: string,
    opts: z.infer<typeof options> = {}
  ) =>
    run(ws, id, parse(options, opts).signal, (note, index) => {
      const host = pageView(binding, id, note.body);
      if (!host) throw unavailable();
      const row = visibleHeading(host, index.rows);
      return {
        version: index.version,
        heading: row ? heading(note.body, id, index.version, row) : null,
      };
    });
  const watchCurrent = watchHeadings(context, current, (host, version) => {
    const data = indices.get(host.store.spaceDoc);
    if (
      !data ||
      data.version !== version ||
      data.revision !== binding.documentRevision(host.store.id)
    )
      return;
    return visibleHeading(host, data.rows)?.id ?? null;
  });
  return {
    async page(
      ws: WorkspaceInfo,
      id: string,
      opts: z.infer<typeof listing> = {}
    ) {
      const { after, limit = 50, signal } = parse(listing, opts);
      return run(ws, id, signal, (note, index) => {
        const start = after ? position(index, after) + 1 : 0;
        const { rows, version } = index;
        const items = rows
          .slice(start, start + limit)
          .map(row => heading(note.body, id, version, row));
        const last = items.at(-1);
        return {
          items,
          ...(last && start + items.length < rows.length
            ? { nextAfter: { id: last.id, version } }
            : {}),
        };
      });
    },
    async current(
      ws: WorkspaceInfo,
      id: string,
      opts: z.infer<typeof options> = {}
    ) {
      return (await current(ws, id, opts)).heading;
    },
    watchCurrent,
    async reveal(
      ws: WorkspaceInfo,
      id: string,
      expected: z.infer<typeof ref>,
      opts: z.infer<typeof options> = {}
    ) {
      const target = parse(ref, expected);
      return run(
        ws,
        id,
        parse(options, opts).signal,
        (note, index, pending) => {
          const row = index.rows[position(index, target)];
          const check = () => {
            note.validate();
            if (binding.documentRevision(id) !== index.revision)
              throw outlineChanged();
          };
          return revealSection(
            binding,
            id,
            note.body,
            row,
            pending,
            check,
            note.authorize
          );
        }
      );
    },
  };
}
