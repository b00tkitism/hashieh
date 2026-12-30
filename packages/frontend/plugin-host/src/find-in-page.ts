import type { EditorHost } from '@blocksuite/affine/std';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import {
  changed,
  exactLine,
  findLines,
  type Found,
  lineText,
} from './find-index';
import { abortable, awaitTables, bounded } from './lifetime';
import { type ReadableNote, readNote } from './note-reader';
import { pageView, revealSection, waitForView } from './outline-view';
import { isDenied } from './read-permission';
import { checkId, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const startOptions = options.extend({ matchCase: z.boolean().optional() });
const singleLine = z
  .string()
  .max(1024)
  .refine(
    value =>
      !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
        value
      )
  );
const literal = singleLine.refine(value => value.length > 0);
const address = z.object({
  blockId: z.string().refine(validId),
  start: z.number().int().min(0),
  expected: literal,
});
const reference = z.object({
  index: z.number().int().min(0),
  version: z.string().uuid(),
});
type MatchRef = z.infer<typeof reference>;
type Options = z.infer<typeof options>;
type Index = {
  scope: string;
  revision: number;
  version: string;
  hits: Found[];
};
type Page = {
  ws: WorkspaceInfo;
  id: string;
  session: AccessSession;
  note: ReadableNote;
  host: EditorHost;
  revision: number;
  scope: string;
  check: () => void;
  releaseSearch: () => void;
};
const closed = () =>
  new PluginError('closed', 'Return to the page and search again');

export function findAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange
) {
  const { binding } = data;
  const { actions } = context.host;
  const scopeFor = revisionScope(context, 'notes.read');
  const searches = new WeakMap<EditorHost, Index>();
  // Claim the editor before loading data. A delayed response must never
  // reselect an old query or leave approval for one of its matches open.
  const active = new WeakMap<EditorHost, AbortController>();

  async function run<T>(
    ws: WorkspaceInfo,
    id: string,
    signal: AbortSignal | undefined,
    work: (page: Page) => Promise<T>,
    operation: 'start' | 'move' | 'write' | 'other' = 'other'
  ) {
    const write = operation === 'write';
    checkId(ws, id);
    const controller = new AbortController();
    const session = openAccess(
      context,
      ws,
      write ? ['notes.read', 'workspace.write'] : ['notes.read'],
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      true
    );
    try {
      const host = pageView(binding, id);
      if (!host) throw closed();
      if (operation === 'start') {
        const previous = active.get(host);
        active.set(host, new AbortController());
        searches.delete(host);
        previous?.abort(changed());
      }
      const generation =
        operation !== 'other' ? active.get(host)?.signal : undefined;
      const superseded = () => controller.abort(changed());
      generation?.addEventListener('abort', superseded);
      const releaseSearch = () =>
        generation?.removeEventListener('abort', superseded);
      const same = () => {
        if (pageView(binding, id) !== host) controller.abort(closed());
      };
      const access = () => {
        if (
          !binding.hasDocument(id) ||
          isDenied(binding, session.workspace, id) ||
          (write &&
            binding.access?.known(session.workspace, id).write === 'denied')
        )
          controller.abort(denied());
        else if (write && binding.readOnly)
          controller.abort(
            new PluginError('read_only', 'This page is read only')
          );
      };
      const unwatch = binding.accessChanged.subscribe(access);
      const off = binding.changes.subscribe(change => {
        if (
          change.docId === id &&
          ['access', 'trashed', 'deleted', 'replaced'].includes(change.kind)
        )
          access();
      });
      const stop = binding.activeChanged.subscribe(same);
      const detach = binding.viewChanged.subscribe(same);
      try {
        return await readNote(context, session, ws, id, note => {
          const scope = scopeFor(session);
          const revision = binding.documentRevision(id);
          if (revision === undefined) throw unavailable();
          const check = () => {
            note.validate();
            controller.signal.throwIfAborted();
            if (pageView(binding, id, note.body) !== host) throw closed();
            if (binding.documentRevision(id) !== revision) throw changed();
          };
          check();
          return work({
            ws,
            id,
            session,
            note,
            host,
            revision,
            scope,
            check,
            releaseSearch,
          });
        });
      } finally {
        stop();
        detach();
        off();
        unwatch();
        releaseSearch();
      }
    } finally {
      session.dispose();
    }
  }

  function index(page: Page, ref: MatchRef) {
    const record = searches.get(page.host);
    if (
      !record ||
      record.scope !== page.scope ||
      record.version !== ref.version ||
      record.revision !== page.revision ||
      !record.hits[ref.index]
    )
      throw changed();
    return record;
  }
  async function select(page: Page, hit: Found, validate: () => void) {
    const { ws, id, note, session } = page;
    const { select, rects } = actions;
    if (!select || !rects) throw unavailable();
    validate();
    await revealSection(
      binding,
      id,
      note.body,
      hit,
      session.signal,
      validate,
      note.authorize
    );
    validate();
    const block = page.host.view.getBlock(hit.id) as
      | (HTMLElement & {
          revealSourceForNavigation?(): void;
          updateComplete?: Promise<unknown>;
        })
      | null;
    if (!block?.isConnected) throw closed();
    const places = [
      {
        workspace: ws.id,
        doc: id,
        id: hit.id,
        offset: hit.start,
        length: hit.length,
      },
    ];
    await awaitTables(session.signal, async pending => {
      if (block.revealSourceForNavigation) {
        block.revealSourceForNavigation();
        if (block.updateComplete)
          await abortable(pending, block.updateComplete);
      }
      // Center the actual range, even in a long paragraph or an unwrapped
      // line of code. The enclosing block can be many screens tall.
      const rect = await waitForView(pending, () => {
        validate();
        if (!block.isConnected) throw closed();
        return rects(places).find(r => r.height > 0);
      });
      pending.throwIfAborted();
      validate();
      const viewport = page.host.closest<HTMLElement>('.affine-page-viewport');
      if (viewport && viewport.scrollHeight > viewport.clientHeight) {
        const box = viewport.getBoundingClientRect();
        viewport.scrollBy({
          top: rect.top + rect.height / 2 - box.top - box.height / 2,
          behavior: 'instant',
        });
      } else {
        // On mobile the entire page scrolls and this viewport grows to
        // fit the note. The keyboard can reduce the visible window.
        const win = page.host.ownerDocument.defaultView;
        const area = win?.visualViewport;
        win?.scrollBy({
          top:
            rect.top +
            rect.height / 2 -
            (area?.offsetTop ?? 0) -
            (area?.height ?? win.innerHeight) / 2,
          behavior: 'instant',
        });
      }
      const text = block.querySelector('rich-text');
      if (text && text.scrollWidth > text.clientWidth) {
        const box = text.getBoundingClientRect();
        text.scrollBy({
          left: rect.left + rect.width / 2 - box.left - box.width / 2,
          behavior: 'instant',
        });
      }
      validate();
      // A find command navigates to the result. A title field or another
      // pane may still have focus, which would leave selection invisible.
      page.host.focus({ preventScroll: true });
      validate();
      if (!page.host.event.active) throw unavailable();
      select(places);
      validate();
    });
  }
  async function show(page: Page, ref: MatchRef, step: number) {
    const { hits, version } = index(page, ref);
    const i = (ref.index + step + hits.length) % hits.length;
    const hit = hits[i];
    const validate = () => {
      page.check();
      index(page, ref);
    };
    await select(page, hit, validate);
    validate();
    const expected = lineText(page.note.body, hit.id).slice(
      hit.start,
      hit.start + hit.length
    );
    return {
      docId: page.id,
      blockId: hit.id,
      start: hit.start,
      expected,
      index: i,
      total: hits.length,
      version,
    };
  }
  function move(step: 1 | -1) {
    return async (
      ws: WorkspaceInfo,
      id: string,
      expected: MatchRef,
      opts: Options = {}
    ) => {
      const ref = parse(reference, expected);
      return run(
        ws,
        id,
        parse(options, opts).signal,
        page => show(page, ref, step),
        'move'
      );
    };
  }
  async function requestReplace(
    ws: WorkspaceInfo,
    id: string,
    expected: MatchRef,
    replacement: string,
    opts: Options = {}
  ) {
    const ref = parse(reference, expected);
    const after = parse(singleLine, replacement);
    return run(
      ws,
      id,
      parse(options, opts).signal,
      async page => {
        const { note, session, host } = page;
        const { workspace, signal } = session;
        const { hits } = index(page, ref);
        const hit = hits[ref.index];
        const line = lineText(note.body, hit.id);
        const before = line.slice(hit.start, hit.start + hit.length);
        if (!before || before === after)
          throw new PluginError('invalid', 'Choose a different replacement');
        const title = () =>
          workspace.docCollection.meta?.getDocMeta(id)?.title ?? '';
        const name = title();
        const validate = () => {
          page.check();
          index(page, ref);
          if (title() !== name) throw changed();
          if (binding.readOnly || host.store.readonly || !data.mayWrite())
            throw new PluginError('read_only', 'This page is read only');
          if (binding.access?.known(workspace, id).write === 'denied')
            throw denied();
        };
        const authorize = async () => {
          validate();
          await note.authorize();
          const verify = async () =>
            binding.permission?.(workspace, 'Doc_Update', id, 'fresh');
          const permitted = session.core.local
            ? await bounded(() => abortable(signal, verify()))
            : await session.request(verify);
          validate();
          if (permitted === false) throw denied();
          if (permitted !== true)
            throw new PluginError(
              'offline',
              'Reconnect to confirm note access'
            );
        };
        validate();
        const doc = await get(ws, id, { signal, requireContent: true });
        try {
          return await confirmedChange(context, session, confirm, async () => {
            await authorize();
            return {
              proposal: {
                kind: 'find-replace',
                doc: { id, title: name },
                blockId: hit.id,
                index: ref.index,
                total: hits.length,
                before,
                after,
                excerpt: {
                  before: line.slice(Math.max(0, hit.start - 70), hit.start),
                  after: line.slice(
                    hit.start + hit.length,
                    hit.start + hit.length + 70
                  ),
                },
              },
              authorize,
              commit: async () => {
                validate();
                doc.transact(() => {
                  validate();
                  // Once this edit is applied, the next find must not turn a
                  // successful save into a stale match that invites a retry.
                  page.releaseSearch();
                  doc.applyTextEdits([
                    {
                      id: hit.id,
                      start: hit.start,
                      expected: before,
                      replacement: after,
                      inherit: 'replaced',
                    },
                  ]);
                });
                if (searches.get(host)?.version === ref.version)
                  searches.delete(host);
                await whenSaved(data, workspace, [id]);
                return 'saved' as const;
              },
            };
          });
        } finally {
          doc.dispose();
        }
      },
      'write'
    );
  }
  return {
    async start(
      ws: WorkspaceInfo,
      id: string,
      query: string,
      opts: z.infer<typeof startOptions> = {}
    ) {
      const term = parse(literal, query);
      const { signal, matchCase = false } = parse(startOptions, opts);
      return run(
        ws,
        id,
        signal,
        async page => {
          const { scope, revision, host, check } = page;
          const hits = await findLines(
            page.note.body,
            term,
            matchCase,
            page.session.signal,
            check
          );
          await page.note.authorize();
          check();
          const version = crypto.randomUUID();
          searches.set(host, { scope, revision, hits, version });
          if (!hits.length) return null;
          return show(page, { version, index: 0 }, 0);
        },
        'start'
      );
    },
    next: move(1),
    previous: move(-1),
    async highlight(
      ws: WorkspaceInfo,
      id: string,
      range: z.infer<typeof address>,
      opts: Options = {}
    ) {
      const value = parse(address, range);
      return run(ws, id, parse(options, opts).signal, page =>
        select(page, exactLine(page.note.body, value), page.check)
      );
    },
    requestReplace,
    async showNative(
      ws: WorkspaceInfo,
      id: string,
      query: string,
      opts: Options = {}
    ) {
      const term = parse(literal, query);
      return run(ws, id, parse(options, opts).signal, async page => {
        if (!binding.nativeFind) throw unavailable();
        const open = await abortable(
          page.session.signal,
          bounded(binding.nativeFind)
        );
        await page.note.authorize();
        page.check();
        open(term);
      });
    },
  };
}
