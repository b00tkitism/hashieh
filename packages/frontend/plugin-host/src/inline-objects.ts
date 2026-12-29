import type * as Y from 'yjs';
import { z } from 'zod';

import { type AccessContext, unavailable } from './access-session';
import { range } from './block-access';
import { BlockTree } from './block-tree';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import {
  type AttachmentInfo,
  checkNeighbours,
  inlineId,
  inlineMark,
  type InlinePosition,
  type InlineValue,
  inlineValue,
  inspectInline,
  siteOf,
  targetsOf,
} from './inline-types';
import { stableText } from './json';
import {
  type NativePage,
  nativePage,
  type NativePageOptions as Options,
} from './native-page';
import { type ReadableNote, readNote } from './note-reader';
import { isDenied } from './read-permission';
import { formatRich, richRuns, richStyle } from './rich-text';
import { textVersions } from './text-versions';
import type { WorkspaceInfo } from './workspace';

const input = z
  .object({
    blockId: inlineId,
    version: z.string().min(1).max(128),
    offset: z.number().int().min(0).max(65536),
    object: inlineValue,
  })
  .strict();
type Input = z.infer<typeof input>;
const formatting = input
  .omit({ object: true })
  .extend({
    length: z.number().int().min(1).max(65536),
    style: richStyle,
  })
  .strict();
const invalid = () =>
  new PluginError('invalid', 'Invalid inline object or position');
const missing = () => new PluginError('not_found', 'Inline target unavailable');

export type InlinePreview = {
  kind: InlineValue['kind'];
  target?: { name: string; id: string };
  blockId?: string;
  mode?: 'page' | 'edgeless';
  label?: string;
  latex?: string;
  url?: string;
  file?: { name: string; id: string };
};

function content({ api, note }: NativePage, block: string) {
  note.validate();
  if (!api.isReachable(block)) throw missing();
  const flavour = api.get(block).get('sys:flavour');
  if (flavour !== 'affine:paragraph' && flavour !== 'affine:list')
    throw invalid();
  return api.text(block);
}
function attachment(
  page: NativePage,
  value: InlineValue
): AttachmentInfo | undefined {
  if (value.kind !== 'footnote' || value.reference.type !== 'attachment')
    return;
  const blocks = page.note.body.getMap<Y.Map<unknown>>('blocks');
  for (const [id, block] of blocks) {
    if (
      block.get('sys:flavour') !== 'affine:attachment' ||
      block.get('prop:sourceId') !== value.reference.blobId ||
      !page.api.isReachable(id)
    )
      continue;
    const name = block.get('prop:name');
    const mime = block.get('prop:type');
    if (typeof name === 'string' && name.trim()) {
      return {
        fileName: name,
        ...(typeof mime === 'string' && mime && { fileType: mime }),
      };
    }
  }
  throw missing();
}
function preview(page: NativePage, value: InlineValue): InlinePreview {
  const target = (id: string) => ({ id, name: page.title(id) });
  if (value.kind === 'formula') return { ...value };
  if (value.kind === 'reference')
    return {
      kind: value.kind,
      target: target(value.pageId),
      blockId: value.blockId,
      mode: value.mode,
      label: value.title,
    };
  const { reference: ref, label, kind } = value;
  if (ref.type === 'url') return { kind, label, url: ref.url };
  if (ref.type === 'doc') return { kind, label, target: target(ref.docId) };
  const file = attachment(page, value);
  if (!file) throw missing();
  return { kind, label, file: { id: ref.blobId, name: file.fileName } };
}

/** Hold at most one extra target note to check a block link. Refuse removed
 * or detached blocks even if their deleted record is still present. */
function checkBlock(target: ReadableNote, block: string) {
  const blocks = target.body.getMap<Y.Map<unknown>>('blocks');
  const tree = BlockTree.of(blocks);
  const page = tree.page;
  const expected = blocks.get(block);
  const check = () => {
    target.validate();
    if (
      !page ||
      !expected ||
      blocks.get(block) !== expected ||
      tree.page !== page ||
      !tree.isIn(block, page, k => blocks.has(k))
    )
      throw missing();
  };
  check();
  return check;
}

function adjacent(text: string, index: number, update: boolean) {
  const before = Array.from(text.slice(0, index));
  const after = Array.from(text.slice(index + (update ? 1 : 0)));
  return {
    before: (before.length > 110 ? '…' : '') + before.slice(-110).join(''),
    after: after.slice(0, 110).join('') + (after.length > 110 ? '…' : ''),
  };
}

export function inlineObjectsAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange
) {
  const use = nativePage(data, context, get);
  const version = textVersions(context);
  const { host, entry } = context;

  async function change(
    ws: WorkspaceInfo,
    id: string,
    raw: Input,
    update: boolean,
    opts: Options
  ) {
    const { blockId, offset, version: expected, object } = parse(input, raw);
    return use(
      ws,
      id,
      opts,
      siteOf(object) ? 'external' : 'write',
      async page => {
        const { api, session, note, doc, title } = page;
        const text = content(page, blockId);
        if (version(session, text) !== expected) throw stale();
        const items = inspectInline(text);
        if (!update && (items.length >= 256 || text.length >= 65536))
          throw new PluginError('limit', 'Choose a shorter paragraph');
        range(text, offset, update ? 1 : 0);
        const old = update
          ? items.find(row => row.offset === offset)?.object
          : undefined;
        if (update && !old) throw stale();
        if (old && (old.kind === 'unavailable' || old.kind === 'mention'))
          throw unavailable();
        const targets = [...new Set([...targetsOf(old), ...targetsOf(object)])];
        await page.authorize(targets, true);
        if (
          old &&
          (old.kind !== object.kind || stableText(old) === stableText(object))
        )
          throw invalid();
        checkNeighbours(items, offset, update, object);
        const review = async (target?: ReadableNote) => {
          const validateBlock =
            target && object.kind === 'reference' && object.blockId
              ? checkBlock(target, object.blockId)
              : undefined;
          const check = () => {
            page.validate(targets, true);
            validateBlock?.();
            if (
              content(page, blockId) !== text ||
              version(session, text) !== expected
            )
              throw stale();
            api.assertPlaced(blockId);
          };
          check();
          const excerpt = adjacent(text.toString(), offset, update);
          const prepare = () => ({
            kind: 'inline-object' as const,
            doc: { id, title: title(id) },
            blockId,
            offset,
            excerpt,
            before: old ? preview(page, old) : null,
            after: preview(page, object),
          });
          const proposal = prepare();
          const makeMark = () => {
            if (
              old?.kind === 'footnote' &&
              object.kind === 'footnote' &&
              old.reference.type === 'url' &&
              old.reference.url === siteOf(object)
            ) {
              // Copy the stored URL descriptor (including the native preview
              // cache) only for the same source. Never accept caller metadata.
              let index = 0;
              for (const run of text.toDelta()) {
                if (index === offset && run.attributes?.footnote)
                  return {
                    footnote: {
                      label: object.label,
                      reference: structuredClone(
                        run.attributes.footnote.reference
                      ),
                    },
                  };
                index += run.insert.length;
              }
              throw stale();
            }
            return inlineMark(object, attachment(page, object));
          };
          const mark = makeMark();
          const recheck = () => {
            check();
            if (
              stableText(prepare()) !== stableText(proposal) ||
              stableText(makeMark()) !== stableText(mark)
            )
              throw stale();
          };
          return confirmedChange(context, session, confirm, async () => ({
            proposal,
            authorize: async () => {
              if (target && target !== note) await target.authorize();
              await page.authorize(targets, true);
              recheck();
            },
            commit: async () => {
              recheck();
              doc.transact(() => {
                const guard = data.authorizations.get(doc);
                if (!guard) throw unavailable();
                guard(note.body, true);
                recheck();
                // Only change the selected attribute on update. Other text,
                // marks and unrecognized attributes belong to the author.
                if (update) text.format(offset, 1, mark);
                else text.insert(offset, ' ', mark);
                richRuns(text);
              });
              await whenSaved(data, session.workspace, [id]);
              return { blockId, offset };
            },
          }));
        };
        if (object.kind !== 'reference' || !object.blockId) return review();
        if (object.pageId === id) return review(note);
        return readNote(context, session, ws, object.pageId, review);
      }
    );
  }

  return {
    async get(ws: WorkspaceInfo, id: string, key: string, opts: Options = {}) {
      const blockId = parse(inlineId, key);
      return use(ws, id, opts, 'read', async page => {
        const { session } = page;
        const text = content(page, blockId);
        const objects = inspectInline(text);
        const token = version(session, text);
        await page.authorize([], false);
        const permitted = await readableSubset(
          session,
          objects.flatMap(item => targetsOf(item.object))
        );
        if (content(page, blockId) !== text || version(session, text) !== token)
          throw stale();
        const visible = (item: InlinePosition): InlinePosition => {
          const { object, offset } = item;
          if (
            (object.kind === 'mention' &&
              !host.grants.has(entry, 'members.read')) ||
            targetsOf(object).some(
              target =>
                !permitted.has(target) ||
                !data.binding.hasDocument(target) ||
                isDenied(data.binding, session.workspace, target) ||
                !session.workspace.docCollection.meta?.getDocMeta(target) ||
                session.workspace.docCollection.meta.getDocMeta(target)?.trash
            )
          )
            return { offset, object: { kind: 'unavailable' } };
          return item;
        };
        return {
          blockId,
          version: token,
          text: text.toString(),
          objects: objects.map(visible),
          runs: richRuns(text),
        };
      });
    },
    async format(
      ws: WorkspaceInfo,
      id: string,
      request: z.input<typeof formatting>,
      opts: Options = {}
    ) {
      const {
        blockId,
        version: expected,
        offset,
        length,
        style,
      } = parse(formatting, request);
      return use(ws, id, opts, 'write', async page => {
        const { doc, session, note, api } = page;
        await page.authorize([], true);
        doc.transact(() => {
          const guard = data.authorizations.get(doc);
          if (!guard) throw unavailable();
          guard(note.body, true);
          page.validate([], true);
          const text = content(page, blockId);
          if (version(session, text) !== expected) throw stale();
          api.assertPlaced(blockId);
          formatRich(text, offset, length, style);
          // Keep the result readable. A limit error rolls this write back.
          richRuns(text);
        });
        await whenSaved(data, session.workspace, [id]);
        return { status: 'formatted' as const, blockId, offset, length };
      });
    },
    async requestInsert(
      ws: WorkspaceInfo,
      id: string,
      request: Input,
      opts: Options = {}
    ) {
      const result = await change(ws, id, request, false, opts);
      return result === 'cancelled'
        ? { status: 'cancelled' as const }
        : { status: 'inserted' as const, ...result };
    },
    async requestUpdate(
      ws: WorkspaceInfo,
      id: string,
      request: Input,
      opts: Options = {}
    ) {
      const result = await change(ws, id, request, true, opts);
      return result === 'cancelled'
        ? { status: 'cancelled' as const }
        : { status: 'updated' as const, ...result };
    },
  };
}
