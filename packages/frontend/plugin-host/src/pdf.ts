import type { z } from 'zod';

import type { AccessContext } from './access-session';
import { stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { inlineId } from './inline-types';
import { stableText } from './json';
import { abortable } from './lifetime';
import type { NativePage } from './native-page';
import { pdfPage } from './pdf-access';
import { position, visiblePage } from './pdf-position';
import {
  addition,
  address,
  allowNewAnnotation,
  type Annotation,
  annotationKey,
  annotationsOn,
  destination,
  inside,
  invalidPDF,
  pdfOptions,
  removal,
  stored,
} from './pdf-types';
import { type PDFView, pdfViews } from './pdf-viewers';
import type { WorkspaceInfo } from './workspace';

type Options = z.infer<typeof pdfOptions>;
type Target = z.infer<typeof address>;
let requests = 0;

export function pdfAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote
) {
  const withHandle = pdfPage(data, context, get);
  const { host, entry } = context;
  const plugin = entry.manifest.id;
  function options(opts: Options) {
    context.check('notes.read');
    context.check('pdf.read');
    const { signal } = parse(pdfOptions, opts);
    const grant = host.grants.signal(entry, 'pdf.read');
    return { signal: signal ? AbortSignal.any([signal, grant]) : grant };
  }

  async function use<T>(
    ws: WorkspaceInfo,
    id: string,
    target: Target,
    opts: Options,
    write: boolean,
    run: (view: PDFView, page: NativePage, check: () => void) => Promise<T>
  ) {
    const { blockId, viewerId, page: index } = target;
    return withHandle(
      ws,
      id,
      options(opts),
      write ? 'write' : 'read',
      async page => {
        const view = [...(pdfViews(host)?.values() ?? [])].find(
          value => value.viewerId(plugin) === viewerId
        );
        if (!view || !view.matches(page, blockId)) throw stale();
        const { source } = view;
        if (!source.pages[index]) throw invalidPDF();
        const access = view.access(plugin);
        await access.wait(page.session.signal);
        const generation = access.generation();
        const check = () => {
          context.check('pdf.read');
          page.validate([], write);
          if (
            view.viewerId(plugin) !== viewerId ||
            !view.matches(page, blockId)
          )
            throw stale();
          if (write) {
            if (generation !== access.generation() || !access.ready())
              throw stale();
            if (source.model.store.readonly)
              throw new PluginError(
                'read_only',
                'The PDF attachment is read-only'
              );
            if (!visiblePage(source, index)) throw stale();
          }
        };
        check();
        if (write) await page.authorize([], true);
        check();
        return run(view, page, check);
      }
    );
  }

  async function writeNote(
    ws: WorkspaceInfo,
    id: string,
    target: Target,
    opts: Options,
    note: Omit<Annotation, 'version'>,
    expected?: Annotation
  ) {
    return use(ws, id, target, opts, true, async ({ source }, page, check) => {
      const { blockId, page: number } = target;
      const size = source.pages[number];
      if (!inside(size, note.region)) throw invalidPDF();
      const key = annotationKey(source.blobId, number, note.id);
      const records = page.doc.records(blockId);
      let result: Annotation | undefined;
      page.doc.transact(() => {
        check();
        const saved = records.get(key);
        if (expected) {
          if (saved === undefined) return;
          if (stableText(saved) !== stableText(expected)) throw stale();
          records.delete(key);
          result = expected;
          return;
        }
        if (saved !== undefined) {
          const prior = stored.safeParse(saved).data;
          if (
            !prior ||
            stableText(prior) !==
              stableText({ ...note, version: prior.version })
          )
            throw new PluginError('conflict', 'This annotation ID is in use');
          result = prior;
          return;
        }
        allowNewAnnotation(
          page.note.body,
          plugin,
          blockId,
          source.blobId,
          number,
          size
        );
        result = { ...note, version: crypto.randomUUID() };
        records.set(key, result);
      });
      await whenSaved(data, page.session.workspace, [id]);
      return result;
    });
  }

  return {
    async views(
      ws: WorkspaceInfo,
      id: string,
      block: string,
      opts: Options = {}
    ) {
      const blockId = parse(inlineId, block);
      return withHandle(ws, id, options(opts), 'read', async page => {
        const matching = [...(pdfViews(host)?.values() ?? [])].filter(
          view => view.matches(page, blockId) && visiblePage(view.source)
        );
        if (matching.length > 32)
          throw new PluginError('limit', 'Too many PDF viewers');
        await Promise.all(matching.map(view => view.watch(context, page)));
        page.validate([], false);
        const results = [];
        for (const view of matching) {
          const viewerId = view.viewerId(plugin);
          if (
            !viewerId ||
            !view.matches(page, blockId) ||
            !view.access(plugin).ready()
          )
            throw stale();
          const state = position(view.source, viewerId);
          if (state) results.push(state);
        }
        return results;
      });
    },
    async reveal(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof destination>,
      opts: Options = {}
    ) {
      const target = parse(destination, input);
      const sequence = ++requests;
      return use(ws, id, target, opts, false, async (view, page, check) => {
        const { region, page: index } = target;
        if (region && !inside(view.source.pages[index], region))
          throw invalidPDF();
        const access = view.access(plugin);
        const signal = AbortSignal.any([
          page.session.signal,
          view.end.signal,
          access.signal,
        ]);
        signal.throwIfAborted();
        check();
        const latest = view.start(sequence, index);
        const current = () => {
          signal.throwIfAborted();
          latest();
          check();
        };
        const end = performance.now() + 8000;
        while (!visiblePage(view.source, index)) {
          current();
          if (performance.now() > end)
            throw new PluginError('timeout', 'PDF page did not appear');
          await abortable(
            signal,
            new Promise<void>(resolve => setTimeout(resolve, 32))
          );
        }
        await page.authorize([], false);
        await access.wait(signal);
        current();
        if (region) view.indicate(plugin, index, region, current);
        current();
        const state = position(view.source, target.viewerId, index);
        if (!state) throw stale();
        return state;
      });
    },
    async annotations(
      ws: WorkspaceInfo,
      id: string,
      input: Target,
      opts: Options = {}
    ) {
      const target = parse(address, input);
      return use(ws, id, target, opts, false, async ({ source }, page) =>
        annotationsOn(
          page.note.body,
          plugin,
          target.blockId,
          source.blobId,
          target.page,
          source.pages[target.page]
        )
      );
    },
    async annotate(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof addition>,
      opts: Options = {}
    ) {
      const { blockId, viewerId, ...note } = parse(addition, input);
      const saved = await writeNote(
        ws,
        id,
        { blockId, viewerId, page: note.page },
        opts,
        note
      );
      if (!saved) throw stale();
      return saved;
    },
    async removeAnnotation(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof removal>,
      opts: Options = {}
    ) {
      const { blockId, viewerId, annotation } = parse(removal, input);
      const removed = await writeNote(
        ws,
        id,
        { blockId, viewerId, page: annotation.page },
        opts,
        annotation,
        annotation
      );
      return { status: removed ? ('removed' as const) : ('absent' as const) };
    },
  };
}
