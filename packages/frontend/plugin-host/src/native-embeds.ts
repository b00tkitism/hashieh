import { I18n } from '@affine/i18n';
import type * as Y from 'yjs';
import { z } from 'zod';

import {
  type AccessContext,
  revisionScope,
  unavailable,
} from './access-session';
import { BlockTree } from './block-tree';
import { canvasLocation, insertCanvasEmbed } from './canvas-embeds';
import { bounds } from './canvas-schema';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { parse, PluginError } from './errors';
import { stableText } from './json';
import {
  type CanvasEmbed,
  canvasEmbed,
  type EmbedPreview,
  embedProps,
  key,
  nativeEmbed,
  visibleEmbed,
} from './native-embed-types';
import {
  type NativePage,
  nativePage,
  type NativePageOptions as Options,
} from './native-page';
import type { WorkspaceInfo } from './workspace';

const insert = z
  .object({ parent: key, before: key.optional(), block: nativeEmbed })
  .strict();
const update = z
  .object({
    blockId: key,
    version: z.string().min(1).max(128),
    block: nativeEmbed,
  })
  .strict();
const boardInsert = z
  .object({
    bounds: bounds.refine(
      value =>
        value.every(n => Math.abs(n) <= 10_000_000) &&
        value[2] <= 100_000 &&
        value[3] <= 100_000
    ),
    block: canvasEmbed,
  })
  .strict();
const boardUpdate = update.extend({ block: canvasEmbed });
type Insert = z.infer<typeof insert> | z.infer<typeof boardInsert>;
type Update = z.infer<typeof update> | z.infer<typeof boardUpdate>;
type State = { blockId: string; version: string; block: CanvasEmbed };
const missing = () => new PluginError('not_found', 'Embed unavailable');
const invalid = () => new PluginError('invalid', 'Invalid native embed change');
const changedKeys = [
  'sys:flavour',
  'prop:pageId',
  'prop:params',
  'prop:caption',
  'prop:url',
  'prop:html',
  'prop:design',
  'prop:style',
  'prop:xywh',
  'prop:rotate',
  'prop:lockedBySelf',
  'prop:footnoteIdentifier',
];
// Observe the concrete registers, including tombstones. An edit and reversal
// is still a new version. Never retain the content after a note unloads.
function versions() {
  const known = new WeakMap<object, { items: unknown[]; version: string }>();
  return (record: Y.Map<unknown>, scope: string) => {
    const current = changedKeys.map(key =>
      record._map.get(key)?.deleted ? null : record._map.get(key)
    );
    let state = known.get(record);
    if (!state || current.some((item, index) => item !== state?.items[index])) {
      state = { items: current, version: crypto.randomUUID() };
      known.set(record, state);
    }
    return scope + state.version;
  };
}

function referenced(block?: CanvasEmbed) {
  if (block && 'pageId' in block.props) return [block.props.pageId];
  return [];
}

function preview(
  block: CanvasEmbed,
  title: (id: string) => string
): EmbedPreview {
  const { flavour, props } = block;
  return {
    kind:
      flavour === 'affine:bookmark'
        ? 'bookmark'
        : flavour.slice('affine:embed-'.length),
    caption: props.caption,
    ...('pageId' in props
      ? { target: { name: title(props.pageId), id: props.pageId } }
      : 'html' in props
        ? { html: props.html }
        : {
            url: props.url,
            ...('style' in props ? { style: props.style } : {}),
          }),
  };
}

/** All writes to native embeds pass through the same review. The synchronous
 * NewBlock and BlockPatch paths never accept a preview URL or live embed. */
export function nativeEmbedsAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange
) {
  const scope = revisionScope(context, 'notes.read');
  const version = versions();

  const withHandle = nativePage(data, context, get);
  function access({ api, doc, note, session }: NativePage, board: boolean) {
    const prefix = scope(session) + (board ? 'canvas.' : 'page.');
    function checkLocation(parent: string) {
      if (!api.isReachable(parent)) throw missing();
      if (
        !['affine:note', 'affine:paragraph', 'affine:list'].includes(
          String(api.get(parent).get('sys:flavour'))
        )
      )
        throw invalid();
    }
    function snapshot(blockId: string): State {
      note.validate();
      const row = doc.block(blockId);
      const parent = api.parent(blockId);
      if (!row || !parent || !api.isReachable(blockId)) throw missing();
      // A concurrent move can leave a card on both the page and the board.
      // Neither placement can authorize changes for the other.
      if (BlockTree.of(api.blocks).parentsOf(blockId).length !== 1)
        throw invalid();
      if (board) {
        if (
          api.get(parent).get('sys:flavour') !== 'affine:surface' ||
          doc.canvas.element(blockId)?.kind !== 'embed'
        )
          throw invalid();
      } else checkLocation(parent);
      const record = api.get(blockId);
      return {
        blockId,
        version: version(record, prefix),
        block: visibleEmbed(row.flavour, row.props, board),
      };
    }
    return { checkLocation, snapshot };
  }

  async function request(
    ws: WorkspaceInfo,
    id: string,
    input: Insert | Update,
    opts: Options,
    board = false
  ) {
    const { block } = input;
    return withHandle(
      ws,
      id,
      opts,
      'url' in block.props ? 'external' : 'write',
      async page => {
        const { session, note, doc, api, title, validate, authorize } = page;
        const { checkLocation, snapshot } = access(page, board);
        const { workspace } = session;
        const previous =
          'blockId' in input ? snapshot(input.blockId) : undefined;
        if ('blockId' in input && input.version !== previous?.version)
          throw stale();
        if (previous && previous.block.flavour !== block.flavour)
          throw invalid();
        const targets = [
          ...new Set([...referenced(block), ...referenced(previous?.block)]),
        ];
        if (targets.includes(id)) throw invalid();
        await authorize(targets, true);
        // Optional undefined fields have the same meaning as omission in the
        // native store. The reviewed values must follow that rule too.
        const fields = Object.fromEntries(
          Object.entries(block.props).filter(([, value]) => value !== undefined)
        );
        const normalize = (board ? canvasEmbed : nativeEmbed).parse({
          ...block,
          props: { ...previous?.block.props, ...fields },
        });
        if (previous && stableText(normalize) === stableText(previous.block))
          throw invalid();
        const props = embedProps(normalize, previous?.block);
        function location() {
          const { store } = api.writable();
          if ('blockId' in input) {
            if (
              !api.isReachable(input.blockId) ||
              snapshot(input.blockId).version !== input.version
            )
              throw stale();
            api.assertPlaced(input.blockId);
            if (board)
              return canvasLocation(page, block.flavour, input.blockId);
            return {
              parent: api.parent(input.blockId),
              blockId: input.blockId,
            };
          }
          if ('bounds' in input)
            return {
              ...canvasLocation(page, block.flavour),
              bounds: input.bounds,
            };
          checkLocation(input.parent);
          const { parent, index, flavour } = api.position(
            input.parent,
            input.before
          );
          if (
            parent !== input.parent ||
            !store.schema.safeValidate(block.flavour, flavour)
          )
            throw invalid();
          const children = api.children(parent);
          return {
            parent,
            index,
            previous: children[index - 1],
            next: children[index],
          };
        }
        const initial = location();
        const proposal = () => ({
          kind: 'native-embed' as const,
          doc: { id, title: title(id) },
          location: board
            ? [
                I18n['com.affine.pageMode.edgeless'](),
                block.flavour,
                'blockId' in input ? input.blockId : initial.parent,
                'bounds' in input
                  ? JSON.stringify(input.bounds)
                  : 'item' in initial
                    ? JSON.stringify(initial.item?.bounds)
                    : undefined,
              ]
                .filter(Boolean)
                .join(' · ')
            : 'blockId' in input
              ? input.blockId
              : (initial.parent ?? ''),
          before: previous ? preview(previous.block, title) : null,
          after: preview(normalize, title),
        });
        const first = proposal();
        const check = () => {
          validate(targets, true);
          if (
            stableText(location()) !== stableText(initial) ||
            stableText(proposal()) !== stableText(first)
          )
            throw stale();
        };
        const outcome = await confirmedChange(
          context,
          session,
          confirm,
          async () => ({
            proposal: first,
            authorize: async () => {
              await authorize(targets, true);
              check();
            },
            commit: async () => {
              check();
              let key = '';
              doc.transact(() => {
                const guard = data.authorizations.get(doc);
                if (!guard) throw unavailable();
                guard(note.body, true);
                check();
                const { store } = api.writable();
                if ('blockId' in input) {
                  key = input.blockId;
                  store.updateBlock(key, props);
                } else if ('bounds' in input) {
                  key = insertCanvasEmbed(
                    data,
                    page,
                    block,
                    props,
                    input.bounds
                  );
                } else {
                  const position = api.position(input.parent, input.before);
                  key = store.addBlock(
                    block.flavour,
                    props,
                    position.parent,
                    position.index
                  );
                }
              });
              await whenSaved(data, workspace, [id]);
              return { blockId: key };
            },
          })
        );
        return outcome === 'cancelled' ? undefined : outcome;
      }
    );
  }
  async function read(
    ws: WorkspaceInfo,
    id: string,
    keyInput: string,
    opts: Options,
    board: boolean
  ) {
    const blockId = parse(key, keyInput);
    return withHandle(ws, id, opts, 'read', async page => {
      const { snapshot } = access(page, board);
      const { authorize } = page;
      const state = snapshot(blockId);
      const targets = referenced(state.block);
      if (targets.includes(id)) throw invalid();
      await authorize(targets, false);
      if (snapshot(blockId).version !== state.version) throw stale();
      return state;
    });
  }
  return {
    async get(
      ws: WorkspaceInfo,
      id: string,
      keyInput: string,
      opts: Options = {}
    ) {
      const state = await read(ws, id, keyInput, opts, false);
      return { ...state, block: parse(nativeEmbed, state.block) };
    },
    getCanvas(
      ws: WorkspaceInfo,
      id: string,
      keyInput: string,
      opts: Options = {}
    ) {
      return read(ws, id, keyInput, opts, true);
    },
    async requestCanvasInsert(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof boardInsert>,
      opts: Options = {}
    ) {
      const result = await request(
        ws,
        id,
        parse(boardInsert, input),
        opts,
        true
      );
      return result
        ? { status: 'inserted' as const, ...result }
        : { status: 'cancelled' as const };
    },
    async requestCanvasUpdate(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof boardUpdate>,
      opts: Options = {}
    ) {
      const result = await request(
        ws,
        id,
        parse(boardUpdate, input),
        opts,
        true
      );
      return result
        ? { status: 'updated' as const, ...result }
        : { status: 'cancelled' as const };
    },
    async requestInsert(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof insert>,
      opts: Options = {}
    ) {
      const result = await request(ws, id, parse(insert, input), opts);
      return result
        ? { status: 'inserted' as const, ...result }
        : { status: 'cancelled' as const };
    },
    async requestUpdate(
      ws: WorkspaceInfo,
      id: string,
      input: z.infer<typeof update>,
      opts: Options = {}
    ) {
      const result = await request(ws, id, parse(update, input), opts);
      return result
        ? { status: 'updated' as const, ...result }
        : { status: 'cancelled' as const };
    },
  };
}
