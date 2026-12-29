import * as Y from 'yjs';
import { z } from 'zod';

import { blockAccess } from './block-access';
import type { Asset, Format } from './convert';
import { canvasSize, insertContent, linkCanvas } from './copy-blocks';
import type { noteEditor } from './doc-edit';
import type { DataContext } from './doc-handle';
import type { lifecycleAPI } from './doc-lifecycle';
import { linksAPI } from './doc-links';
import { assertChangeable, beginCreation, services } from './doc-writes';
import { parse, PluginError, stored } from './errors';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import { withNote } from './read-blocks';
import { callSignal, isDenied } from './read-permission';
import { markdownView } from './render-markdown';
import { writesDirectly } from './transactions';
import type { Workspace, WorkspaceInfo } from './workspace';
import { workspaceFiles } from './workspace-files';

const format = z.enum(['markdown', 'html', 'snapshot']);
// Drawings exported in an iframe have that frame's Blob prototype.
function isBlob(value: unknown) {
  try {
    Blob.prototype.slice.call(value, 0, 0);
    return true;
  } catch {
    return false;
  }
}
const exportOptions = z
  .object({
    format,
    blockIds: z.array(z.string()).optional(),
    signal: z.custom<AbortSignal>().optional(),
  })
  .strict();
const importOptions = z
  .object({
    format,
    into: z
      .object({
        doc: z.string(),
        parent: z.string(),
        before: z.string().optional(),
      })
      .strict()
      .optional(),
    title: z.string().max(10_000).optional(),
    assets: z
      .array(
        z
          .object({ path: z.string().min(1), blob: z.custom<Blob>(isBlob) })
          .strict()
      )
      .default([]),
    signal: z.custom<AbortSignal>().optional(),
  })
  .strict();
type ExportOptions = {
  format: Format;
  blockIds?: string[];
  signal?: AbortSignal;
};
type ImportOptions = {
  format: Format;
  into?: { doc: string; parent: string; before?: string };
  title?: string;
  assets?: Asset[];
  signal?: AbortSignal;
};
/** Longer texts would freeze the page while they are read. */
const longest = 20_000_000;

const documentOf = (workspace: Workspace, id: string) => {
  const document = workspace.docCollection.docs.get(id);
  if (!document) {
    throw new PluginError('closed', 'Closed document');
  }
  return document;
};

/** Shows Markdown with the converter that also imports it. */
export function markdownViews(
  context: Pick<DataContext, 'binding' | 'check' | 'lifetime'>,
  openURL: (url: string) => void
) {
  const { binding, check, lifetime } = context;
  const { parseLink } = linksAPI(context);
  return (
    el: Element,
    markdown: string,
    options: Parameters<typeof markdownView>[2] = {}
  ) => {
    check();
    const workspace = binding.workspace;
    if (!workspace) {
      throw new PluginError('unavailable', 'Open a workspace first');
    }
    const mayRead = (id: string) => !isDenied(binding, workspace, id);
    return markdownView(el, markdown, options, {
      lifetime,
      async open() {
        const module = await services(context, workspace).converter();
        return module.markdownReader(module.source(mayRead));
      },
      title: id =>
        mayRead(id)
          ? workspace.docCollection.meta?.getDocMeta(id)?.title || undefined
          : undefined,
      resolve(url) {
        const found = parseLink(url);
        const [block] = found?.blocks ?? [];
        return found?.workspace === workspace.id
          ? { doc: found.doc, ...(block !== undefined && { block }) }
          : undefined;
      },
      follow({ url, doc, block }) {
        if (url !== undefined) {
          openURL(url);
        } else if (
          doc !== undefined &&
          binding.workspace === workspace &&
          binding.hasDocument(doc)
        ) {
          binding.openDoc?.(doc, { blockId: block });
        }
      },
    });
  };
}

/** Notes as Markdown, HTML or AFFiNE's own format, and back. */
export function convertAPI(
  context: DataContext,
  {
    edit,
    make,
  }: {
    edit: ReturnType<typeof noteEditor>;
    make: ReturnType<typeof lifecycleAPI>['make'];
  }
) {
  const { binding, lifetime, check } = context;

  /** The converters are large, so they are loaded for the first use. */
  async function tools(workspace: Workspace, external?: AbortSignal) {
    const core = services(context, workspace);
    const signal = callSignal(binding, lifetime, external);
    const run = <T>(work: Promise<T>) => abortable(signal, work);
    const module = await run(core.converter());
    const source = module.source(id => !isDenied(binding, workspace, id));
    return { module, source, run, signal };
  }

  return {
    async export(ws: WorkspaceInfo, id: string, options: ExportOptions) {
      check();
      const {
        format,
        blockIds,
        signal: external,
      } = parse<ExportOptions>(exportOptions, options);
      external?.throwIfAborted();
      // Reads what is stored if the note is not open, and opens nothing.
      const content = await withNote(context, ws, id, external, doc =>
        Y.encodeStateAsUpdate(doc)
      );
      if (!content) {
        throw binding.hasDocument(id)
          ? new PluginError(
              'not_downloaded',
              'This note is not on this device yet'
            )
          : new PluginError('not_found', `Unknown document ${id}`);
      }
      const workspace = binding.require(ws);
      const { module, source, run, signal } = await tools(workspace, external);
      return run(
        module.exportNote(source, {
          id,
          content: content.result,
          format,
          blockIds,
          signal,
        })
      );
    },

    async import(
      ws: WorkspaceInfo,
      data: string | Blob,
      options: ImportOptions
    ) {
      const {
        format,
        into,
        title,
        assets,
        signal: requested,
      } = parse<ImportOptions & { assets: Asset[] }>(importOptions, options);
      requested?.throwIfAborted();
      const workspace = binding.require(ws);
      assertChangeable(context, workspace);
      const creation = into ? undefined : beginCreation(context, ws, requested);
      const external = creation?.signal ?? requested;
      if (into && title !== undefined) {
        throw new PluginError('invalid', 'Only a new note takes a title');
      }
      if (typeof data !== 'string' && !isBlob(data)) {
        throw new PluginError('invalid', 'Expected text or a Blob');
      }
      if ((typeof data === 'string' ? data.length : data.size) > longest) {
        throw new PluginError('limit', 'The file is too large');
      }
      // Creating it asks again. This spares the work if it is refused.
      await creation?.authorize();
      const text =
        typeof data === 'string'
          ? data
          : new TextDecoder().decode(await readBlob(data));
      const { module, source, run, signal } = await tools(workspace, external);
      const reading = module.readContent(source, {
        text,
        format,
        title,
        assets,
        signal,
      });
      // Also if the plugin stops waiting for it.
      const content = await run(reading).catch(error => {
        reading.then(
          late => late.dispose(),
          () => {}
        );
        throw error;
      });
      try {
        for (const [key, file] of content.files) {
          const data = new Uint8Array(await file.arrayBuffer());
          signal.throwIfAborted();
          assertChangeable(context, workspace);
          await run(
            stored(workspace.engine.blob.set({ key, data, mime: file.type }))
          );
          signal.throwIfAborted();
          workspaceFiles(context.files, binding.session).verified.set(key, {
            size: file.size,
            mime: file.type,
          });
        }
        const { blocks: blockIds, warnings } = content;
        const warnMissing = (ids: string[]) =>
          warnings.push(...ids.map(id => `Missing canvas element: ${id}`));
        if (!into) {
          warnMissing(linkCanvas(content));
          const docId = await make(
            ws,
            {
              title: content.title,
              content,
              signal: external,
            },
            creation
          );
          return { docId, blockIds, warnings };
        }
        const { doc: docId, parent, before } = into;
        const size = canvasSize(content.doc);
        if (size) {
          warnings.push(`Left out: the canvas (${size})`);
        }
        const write = () => {
          const document = documentOf(workspace, docId);
          const { spaceDoc } = document;
          const access = blockAccess(
            spaceDoc.getMap('blocks'),
            () => {},
            () => binding.editor?.(spaceDoc) ?? binding.notes.editor(document)
          );
          const { store } = access.writable();
          const place = access.position(parent, before);
          for (const id of blockIds) {
            const flavour = String(
              content.doc
                .getMap<Y.Map<unknown>>('blocks')
                .get(id)
                ?.get('sys:flavour')
            );
            if (!store.schema.safeValidate(flavour, place.flavour)) {
              throw new PluginError(
                'invalid',
                `${place.flavour} cannot contain ${flavour}`
              );
            }
          }
          warnMissing(linkCanvas(content, spaceDoc));
          writesDirectly(spaceDoc);
          insertContent(content, spaceDoc, place.parent, place.index);
        };
        await edit(ws, docId, write, { signal: external });
        return { docId, blockIds, warnings };
      } finally {
        content.dispose();
      }
    },
  };
}
