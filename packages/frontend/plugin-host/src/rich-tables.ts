import * as Y from 'yjs';
import { z } from 'zod';

import {
  type AccessContext,
  revisionScope,
  unavailable,
} from './access-session';
import { stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import {
  type NativePage,
  nativePage,
  type NativePageOptions as Options,
} from './native-page';
import { validId } from './reviewed-note';
import { protectedOffsets, replaceCellText } from './rich-cell-text';
import { formatRich, richRuns, richStyle } from './rich-text';
import {
  type Axis,
  cellFill,
  fill,
  lineId,
  tableLayout,
  type TablePage,
  width,
} from './table-layout';
import { cellKey, tableFlavour } from './tables';
import { textVersions } from './text-versions';
import { writesDirectly } from './transactions';
import type { WorkspaceInfo } from './workspace';

const blockId = z.string().refine(validId);
const version = z.string().min(1).max(128);
const listing = z
  .object({
    blockId,
    axis: z.enum(['rows', 'columns']),
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().min(1).max(128).optional(),
  })
  .strict();
const cell = z.object({ blockId, rowId: lineId, columnId: lineId }).strict();
const index = z.number().int().min(0).max(65536);
const selection = cell.extend({ version, offset: index, length: index });
const replacement = selection.extend({
  kind: z.literal('replace'),
  text: z
    .string()
    .max(65536)
    .refine(value => !/[\0\ud800-\udfff]/u.test(value)),
  style: richStyle.optional(),
});
const change = z.discriminatedUnion('kind', [
  replacement,
  selection.extend({ kind: z.literal('format'), style: richStyle }),
  z
    .object({
      kind: z.literal('row'),
      blockId,
      version,
      rowId: lineId,
      background: fill,
    })
    .strict(),
  z
    .object({
      kind: z.literal('column'),
      blockId,
      version,
      columnId: lineId,
      background: fill.optional(),
      width: width.optional(),
    })
    .strict(),
]);
const missing = () => new PluginError('not_found', 'Table unavailable');

function table(page: NativePage, id: string, write: boolean) {
  page.validate([], write);
  if (!page.api.isReachable(id)) throw missing();
  const block = page.api.get(id);
  if (block.get('sys:flavour') !== tableFlavour || block.get('sys:id') !== id)
    throw missing();
  if (write) page.api.assertPlaced(id);
  return block;
}

function readCell(
  block: Y.Map<unknown>,
  { rowId, columnId }: z.infer<typeof cell>
) {
  const background = cellFill(block, rowId, columnId);
  const text = block.get(cellKey(rowId, columnId));
  // Simultaneously inserted rows and columns may have no shared text at
  // their intersection. Two clients initializing it separately would lose
  // one edit on merge. Keep the uninitialized cell untouched.
  if (!(text instanceof Y.Text))
    throw new PluginError(
      'unavailable',
      'This table cell has no editable text'
    );
  if (text.length > 65536)
    throw new PluginError('limit', 'Choose a shorter table cell');
  return { text, background };
}

export function richTablesAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote
) {
  const withPage = nativePage(data, context, get);
  const scope = revisionScope(context, 'notes.read');
  const textVersion = textVersions(context);
  const layout = tableLayout();
  function page<A extends Axis>(
    ws: WorkspaceInfo,
    id: string,
    input: z.infer<typeof listing> & { axis: A },
    opts?: Options
  ): Promise<TablePage<A>>;
  async function page(
    ws: WorkspaceInfo,
    id: string,
    input: z.infer<typeof listing>,
    opts: Options = {}
  ) {
    const { blockId, axis, limit = 50, cursor } = parse(listing, input);
    return withPage(ws, id, opts, 'read', async page => {
      await page.authorize([], false);
      const block = table(page, blockId, false);
      const revision = data.binding.documentRevision(id);
      return layout.page(
        block,
        revision,
        scope(page.session),
        axis,
        limit,
        cursor
      );
    });
  }
  return {
    page,
    async cell(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof cell>,
      opts: Options = {}
    ) {
      const address = parse(cell, input);
      return withPage(ws, id, opts, 'read', async page => {
        await page.authorize([], false);
        const { text, background } = readCell(
          table(page, address.blockId, false),
          address
        );
        return {
          ...address,
          background,
          text: text.toString(),
          runs: richRuns(text),
          protectedOffsets: protectedOffsets(text),
          version: textVersion(page.session, text),
        };
      });
    },
    async update(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof change>,
      opts: Options = {}
    ) {
      const edit = parse(change, input);
      return withPage(ws, id, opts, 'write', async page => {
        await page.authorize([], true);
        const { doc, session, note } = page;
        doc.transact(() => {
          const guard = data.authorizations.get(doc);
          if (!guard) throw unavailable();
          guard(note.body, true);
          const block = table(page, edit.blockId, true);
          if (edit.kind === 'row' || edit.kind === 'column') {
            writesDirectly(block.doc);
            if (edit.kind === 'row')
              layout.update(
                block,
                scope(session),
                'rows',
                edit.rowId,
                edit.version,
                edit.background
              );
            else
              layout.update(
                block,
                scope(session),
                'columns',
                edit.columnId,
                edit.version,
                edit.background,
                edit.width
              );
            return;
          }
          const { text } = readCell(block, edit);
          if (textVersion(session, text) !== edit.version) throw stale();
          if (edit.kind === 'format')
            formatRich(text, edit.offset, edit.length, edit.style);
          else replaceCellText(text, edit);
          // Keep the resulting cell within the read limits. An oversized
          // change rolls back together with the rest of this transaction.
          richRuns(text);
        });
        await whenSaved(data, session.workspace, [id]);
        return { status: 'updated' as const };
      });
    },
  };
}
