import * as Y from 'yjs';

import {
  type AICanvasOperation,
  type AICanvasPreview,
  prepareAICanvas,
} from './ai-canvas';
import { AIError, type AIErrorCode } from './ai-error';
import type {
  AIEditOperation,
  ExpectedBlock,
  OperationOf,
  Place,
} from './ai-plan';
import { type AIJson, copyAIJson } from './ai-schema';
import { blockAccess } from './block-access';
import { referencesOf } from './block-references';
import { addBlocks, changedProps, newBlocks } from './block-types';
import { canvasElements } from './canvas-elements';
import { type CanvasSource, same, storeCanvas } from './canvas-model';
import { contentOf, recordWrite, remaining } from './doc-edit';
import type { DataContext } from './doc-handle';
import {
  type MetaPatch,
  metaPatch,
  metaReader,
  propertiesOf,
  titleOf,
  writeMeta,
} from './doc-metadata';
import { authorize, readyServices, whenSaved } from './doc-writes';
import { docsAPI } from './docs-api';
import { parse, PluginError, type PluginErrorCode } from './errors';
import { canRestore, restore } from './note-undo';
import { updateText } from './text-diff';
import type { Workspace } from './workspace';

export type AIChange = {
  /** Missing for a change of text, and then `target` is the block. */
  type?: AIEditOperation['type'];
  target: string;
  /** Text by which a person knows the block. */
  label?: string;
  /** Where the block goes: beside or in which other one, by its text. */
  place?: { at: 'before' | 'after' | 'parent'; text?: string };
  before: AIJson;
  after: AIJson;
};
export type AIDocumentPreview = {
  document: { id: string; title: string };
  changes: AIChange[];
  diagram?: AICanvasPreview;
};

const codes: Partial<Record<PluginErrorCode | AIErrorCode, AIErrorCode>> = {
  invalid: 'invalid_request',
  not_found: 'invalid_request',
  limit: 'limit_exceeded',
  stale: 'conflict',
  closed: 'conflict',
  conflict: 'conflict',
  read_only: 'permission_denied',
  permission_denied: 'permission_denied',
  missing_capability: 'permission_denied',
  disposed: 'cancelled',
  offline: 'offline',
  timeout: 'timeout',
  unavailable: 'unavailable',
  not_downloaded: 'unavailable',
};

/**
 * The code for a failure of the note's own methods. Their text can name parts
 * of a note, so only the plugin gets it, as `cause`, and never the chat.
 */
export function editError(error: unknown, place?: string) {
  if (
    error instanceof AIError &&
    error.code === 'invalid_request' &&
    place &&
    !error.detail?.startsWith('At ')
  ) {
    const detail = [`At ${place}.`, error.detail ?? []].flat().join(' ');
    return new AIError(error.code, detail, { cause: error });
  }
  if (error instanceof AIError || !(error instanceof PluginError)) {
    return error;
  }
  const code = codes[error.code];
  return code
    ? new AIError(code, place && `At ${place}.`, { cause: error })
    : error;
}

const textFlavours = new Set([
  'affine:paragraph',
  'affine:list',
  'affine:code',
]);
// Notes and canvases are not content. `DocHandle` refuses these as well.
const fixed = new Set(['affine:page', 'affine:surface', 'affine:note']);

const isInsideCharacter = (value: string, index: number) =>
  /[\uD800-\uDBFF]/.test(value[index - 1]) &&
  /[\uDC00-\uDFFF]/.test(value[index]);

const apis = new WeakMap<DataContext, ReturnType<typeof docsAPI>>();
function docsOf(context: DataContext) {
  const api = apis.get(context) ?? docsAPI(context);
  apis.set(context, api);
  return api;
}

type Handle = Awaited<ReturnType<ReturnType<typeof docsAPI>['get']>>;

/** Text edits of one block, from right to left. */
function textAfter(before: string, edits: OperationOf<'text.replace'>[]) {
  let after = before;
  let next = Infinity;
  for (const { start, expected, replacement } of edits.toSorted(
    (left, right) => right.start - left.start
  )) {
    if (start + expected.length > next || start === next) {
      throw new AIError('invalid_request');
    }
    next = start;
    after =
      after.slice(0, start) +
      replacement +
      after.slice(start + expected.length);
  }
  return after;
}

/** The metadata half. It is in other documents than the blocks. */
async function prepareMeta(
  context: DataContext,
  workspace: Workspace,
  id: string,
  { patch: input, expected }: OperationOf<'doc.meta'>,
  signal: AbortSignal
) {
  const patch = parse(metaPatch, input);
  const core = await readyServices(context, workspace, signal);
  const read = () => {
    const meta = metaReader(workspace, core)(id);
    if (!meta) {
      throw new AIError('conflict');
    }
    return meta;
  };
  const before = read();
  const { tags, properties, ...fields } = patch;
  // A note without a favorite mark or a title has no value there.
  const value = (item: unknown) => (item === 0 ? 0 : item || null);
  const isEqual = (a: unknown, b: unknown) =>
    a === b || same(value(a), value(b));
  const assertSame = (field: string, wanted: unknown, known: unknown) => {
    if (!isEqual(wanted, known)) {
      throw new AIError('conflict', `At expected.${field}.`);
    }
  };
  const values = before as unknown as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    assertSame(key, expected[key], values[key]);
  }
  for (const key of Object.keys(properties ?? {})) {
    const wanted = expected.properties as Record<string, unknown> | undefined;
    assertSame(`properties.${key}`, wanted?.[key], before.properties[key]);
  }
  const sorted = (value: unknown) =>
    Array.isArray(value) ? value.map(String).sort() : value;
  if (Array.isArray(tags)) {
    // Setting the whole list takes away what others have added.
    assertSame('tags', sorted(expected.tags), sorted(before.tags));
  }
  writeMeta(core, id, patch);
  const wanted = Array.isArray(tags)
    ? tags
    : [
        ...before.tags.filter(tag => !tags?.remove?.includes(tag)),
        ...(tags?.add ?? []),
      ];
  const added = [...new Set(wanted)].filter(tag => !before.tags.includes(tag));
  const removed = before.tags.filter(tag => !wanted.includes(tag));

  const tagNames = new Map(core.tags().map(tag => [tag.id, tag.name]));
  const names = (ids: readonly string[]) =>
    ids.map(tag => tagNames.get(tag) ?? tag);
  const propertyNames = new Map(
    propertiesOf(core).map(({ id, name }) => [id, name])
  );
  const change = (target: string, from: unknown, to: unknown): AIChange => ({
    type: 'doc.meta',
    target,
    before: (from ?? null) as AIJson,
    after: (to ?? null) as AIJson,
  });
  const changes = [
    ...Object.entries(fields).map(([key, value]) =>
      change(key, values[key], value)
    ),
    ...(added.length || removed.length
      ? [
          change('tags', names(before.tags), [
            ...names(before.tags.filter(tag => !removed.includes(tag))),
            ...names(added),
          ]),
        ]
      : []),
    ...Object.entries(properties ?? {}).map(([key, value]) =>
      change(propertyNames.get(key) ?? key, before.properties[key], value)
    ),
  ].filter(({ before, after }) => !same(before, after));
  if (!changes.length) {
    throw new AIError('invalid_request', 'doc.meta changes nothing.');
  }

  /** Whether the fields have these values, except for tags of others. */
  const has = (from: MetaPatch, isAfter: boolean) => {
    const now = read() as unknown as Record<string, unknown>;
    const nowProperties = now.properties as Record<string, unknown>;
    const nowTags = now.tags as string[];
    const [present, absent] = isAfter ? [added, removed] : [removed, added];
    return (
      Object.keys(fields).every(key =>
        isEqual(now[key], (from as Record<string, unknown>)[key])
      ) &&
      Object.keys(properties ?? {}).every(key =>
        isEqual(nowProperties[key], from.properties?.[key])
      ) &&
      present.every(tag => nowTags.includes(tag)) &&
      !absent.some(tag => nowTags.includes(tag))
    );
  };
  const old = Object.fromEntries(
    Object.keys(fields).map(key => [
      key,
      values[key] ?? (key === 'journal' ? null : undefined),
    ])
  );
  const reverse: MetaPatch = {
    ...old,
    ...(properties && {
      properties: Object.fromEntries(
        Object.keys(properties).map(key => [
          key,
          before.properties[key] ?? null,
        ])
      ),
    }),
    tags: { add: removed, remove: added },
  };
  const { title } = patch;
  const write = (values: MetaPatch) => {
    const apply = writeMeta(core, id, values);
    if (values.title !== undefined) {
      core.setTitle(id, values.title);
    }
    apply(read().tags);
  };
  return {
    changes,
    title,
    authorize: (signal: AbortSignal) =>
      authorize(context, workspace, 'Doc_Update', id, signal),
    check() {
      if (!has(reverse, false)) {
        throw new AIError('conflict');
      }
    },
    write: () => write(patch),
    canUndo: () => has(patch, true),
    undo: () => write(reverse),
  };
}

/**
 * Checks what a plan wants to do in one note, which need not be open. Nothing
 * is written before `write`, and that is synchronous, so that several notes
 * can be checked and then written with nothing in between.
 */
export async function prepareDocument(
  context: DataContext,
  docId: string,
  operations: AIEditOperation[],
  signal: AbortSignal
) {
  const { binding, contributions } = context;
  const workspace = binding.require();
  const version = binding.workspaceRevision;
  if (!binding.docPermission) {
    throw new AIError('permission_denied');
  }
  const handle = await docsOf(context).get(workspace, docId, {
    signal,
    requireContent: true,
  });
  let disposed = false;
  let isChanged = true;
  const modified = () => {
    isChanged = true;
  };
  const document = workspace.docCollection.docs.get(docId);
  const doc = contentOf(workspace, docId);
  doc.on('update', modified);
  const dispose = () => {
    if (!disposed) {
      disposed = true;
      doc.off('update', modified);
      handle.dispose();
    }
  };
  try {
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    const editor = () => {
      const active =
        binding.editor?.(doc) ?? (document && binding.notes.editor(document));
      if (!active) {
        throw new AIError('unavailable');
      }
      return active;
    };
    const access = blockAccess(blocks, () => {}, editor);
    const references = {
      ...referencesOf(context, workspace, blocks),
      types: contributions?.database,
    };
    let writable: (() => boolean) | undefined;
    let meta: Awaited<ReturnType<typeof prepareMeta>> | undefined;
    const targets: (() => void)[] = [];

    const check = () => {
      if (
        disposed ||
        binding.workspace !== workspace ||
        binding.workspaceRevision !== version ||
        !binding.hasDocument(docId) ||
        workspace.docCollection.docs.get(docId) !== document ||
        document?.spaceDoc !== doc
      ) {
        throw new AIError('conflict');
      }
      if (!handle.canWrite || !writable?.()) {
        // Without an answer of the server, nobody has refused it.
        const isUnknown =
          binding.access?.known(workspace, docId).write === 'unknown';
        throw new AIError(isUnknown ? 'offline' : 'permission_denied');
      }
      meta?.check();
    };
    const checkTargets = () => {
      for (const target of targets) {
        target();
      }
      isChanged = false;
    };
    const validate = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const permission = binding.docPermission;
      if (!permission) {
        throw new AIError('permission_denied');
      }
      writable = await permission(workspace, docId);
      signal.throwIfAborted();
      await meta?.authorize(signal);
      check();
    };
    await validate(signal);

    const assertUnlocked = (id: string) => {
      const { store } = editor();
      const visited = new Set<string>();
      for (
        let current: string | undefined = id;
        current;
        current = store.getParent(current)?.id
      ) {
        if (visited.has(current) || visited.size >= 256) {
          throw new AIError('invalid_request');
        }
        visited.add(current);
        const model = store.getBlock(current)?.model;
        if (
          blocks.get(current)?.get('prop:locked') === true ||
          (model &&
            'isLocked' in model &&
            typeof model.isLocked === 'function' &&
            model.isLocked())
        ) {
          throw new AIError('permission_denied');
        }
      }
    };
    const read = (id: string) => {
      const block = handle.block(id);
      if (!block) {
        throw new AIError('invalid_request', 'A block does not exist.');
      }
      return block;
    };
    type Block = ReturnType<typeof read>;
    const labelOf = ({ text }: Block) =>
      text.trim() ? { label: text.trim().slice(0, 120).toWellFormed() } : {};
    const placeOf = (at: Place): Pick<AIChange, 'place'> => {
      const [[side, id]] = Object.entries(at) as [
        [NonNullable<AIChange['place']>['at'], string],
      ];
      const { label: text } = labelOf(read(id));
      return { place: { at: side, ...(text && { text }) } };
    };
    /** A block that may be changed and is as the plugin has seen it. */
    const target = (id: string, expected: ExpectedBlock) => {
      const block = read(id);
      assertUnlocked(id);
      const known = block as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(expected)) {
        const isSame =
          key === 'props'
            ? Object.entries(value as object).every(([name, item]) =>
                same(item, block.props[name])
              )
            : value === undefined || same(value, known[key]);
        if (!isSame) {
          throw new AIError('conflict');
        }
      }
      return block;
    };
    const assertOwn = ({ id, flavour }: Block) => {
      const around = access.parent(id);
      if (
        !contributions?.blocks.has(flavour) &&
        (!flavour.startsWith('affine:') ||
          fixed.has(flavour) ||
          !around ||
          blocks.get(around)?.get('sys:flavour') === 'affine:surface')
      ) {
        throw new AIError('invalid_request', 'This block cannot be changed.');
      }
    };
    const watch = (id: string, part: (block: Block) => unknown) => {
      const seen = part(read(id));
      targets.push(() => {
        const block = handle.block(id);
        if (!block || !same(part(block), seen)) {
          throw new AIError('conflict');
        }
        assertUnlocked(id);
      });
    };
    const own = ({ flavour, text, props }: Block) => [flavour, text, props];
    const tree = (
      block: Block,
      skip?: ReadonlyMap<string, unknown>
    ): AIJson => ({
      flavour: block.flavour,
      ...(block.text && { text: block.text }),
      props: Object.fromEntries(
        Object.entries(block.props).filter(([key]) => key !== 'text')
      ) as AIJson,
      ...(block.children.length && {
        children: block.children.flatMap(id => {
          const child = skip?.has(id) ? undefined : handle.block(id);
          return child ? tree(child, skip) : [];
        }),
      }),
    });
    /** Where the plan moves blocks, by the block that a parent really lists. */
    const moved = new Map<string, string>();
    const listed = (id: string) => editor().store.getMirrorId(id) ?? id;
    /** The parent of a block once the plan is carried out so far. */
    const parentAfter = (id: string) => {
      const known = listed(id);
      return moved.get(known) ?? access.parent(known);
    };
    const isInside = (id: string, holders: ReadonlySet<string>) => {
      for (let at: string | undefined = id; at; at = parentAfter(at)) {
        if (holders.has(at)) {
          return true;
        }
      }
      return false;
    };
    let operationAt = '';
    /** Blocks that the plan builds on, so that they have to stay. */
    const used: { place: string; id: string }[] = [];
    /** Where something goes, as long as what it goes beside stays there. */
    const place = (at?: Place) => {
      const find = () => access.place(at);
      const { parent } = find();
      const anchor = at && Object.values(at)[0];
      const to =
        (anchor && at && !('parent' in at) && moved.get(listed(anchor))) ||
        parent;
      used.push({ place: operationAt, id: to });
      assertUnlocked(anchor ?? parent);
      targets.push(() => {
        assertUnlocked(anchor ?? parent);
        if (find().parent !== parent) {
          throw new AIError('conflict');
        }
      });
      const flavour = String(access.get(to).get('sys:flavour'));
      return { parent: to, flavour, find };
    };

    const changes: AIChange[] = [];
    const steps: (() => void)[] = [];
    const later: (() => void)[] = [];
    const deletions: (() => void)[] = [];
    const texts = new Map<
      string,
      { before: string; edits: OperationOf<'text.replace'>[] }
    >();
    const structural = new Set<string>();
    const once = (id: string) => {
      if (structural.has(id)) {
        throw new AIError('invalid_request', 'A block is named twice.');
      }
      structural.add(id);
    };

    const replaceText = (operation: OperationOf<'text.replace'>) => {
      const { blockId, start, expected, replacement } = operation;
      if (!expected.isWellFormed() || !replacement.isWellFormed()) {
        throw new AIError('invalid_request');
      }
      const block = blocks.get(blockId);
      const content = block?.get('prop:text');
      if (
        !(content instanceof Y.Text) ||
        !textFlavours.has(String(block?.get('sys:flavour')))
      ) {
        throw new AIError('invalid_request');
      }
      if (content.length > 60_000) {
        throw new AIError('limit_exceeded');
      }
      if (
        content
          .toDelta()
          .some((part: { insert?: unknown }) => typeof part.insert !== 'string')
      ) {
        throw new AIError('invalid_request');
      }
      assertUnlocked(blockId);
      used.push({ place: operationAt, id: blockId });
      const known = texts.get(blockId);
      const before = known?.before ?? content.toString();
      const end = start + expected.length;
      if (
        !Number.isSafeInteger(end) ||
        end > before.length ||
        before.slice(start, end) !== expected ||
        isInsideCharacter(before, start) ||
        isInsideCharacter(before, end) ||
        expected === replacement
      ) {
        throw new AIError('conflict');
      }
      if (known) {
        known.edits.push(operation);
        return;
      }
      texts.set(blockId, { before, edits: [operation] });
      targets.push(() => {
        if (
          blocks.get(blockId)?.get('prop:text') !== content ||
          content.toString() !== before
        ) {
          throw new AIError('conflict');
        }
        assertUnlocked(blockId);
      });
    };

    const structure = (
      operation: Exclude<
        AIEditOperation,
        AICanvasOperation | OperationOf<'text.replace'>
      >
    ) => {
      switch (operation.type) {
        case 'doc.meta':
          return;
        case 'block.insert': {
          const { at, blocks: input } = operation;
          const { flavour: around, find } = place(at);
          const build = () => {
            const { store } = editor();
            const trees = newBlocks(input, references, () =>
              store.workspace.idGenerator()
            );
            if (
              trees.some(
                ({ flavour }) => !store.schema.safeValidate(flavour, around)
              )
            ) {
              throw new AIError('invalid_request', 'A block does not fit.');
            }
            return trees;
          };
          build();
          const beside = at && Object.values(at)[0];
          changes.push({
            type: operation.type,
            target: beside ?? docId,
            ...(beside && labelOf(read(beside))),
            ...(at && placeOf(at)),
            before: null,
            after: input as AIJson,
          });
          steps.push(() => {
            const { parent, index } = find();
            const { store, Text } = editor();
            addBlocks(store, Text, build(), parent, index);
          });
          return;
        }
        case 'block.update': {
          const { blockId, expected, patch } = operation;
          const block = target(blockId, expected);
          once(blockId);
          used.push({ place: operationAt, id: blockId });
          const values = changedProps(block.flavour, patch, references);
          const keys = Object.keys(patch);
          const pick = (from: Record<string, unknown>) =>
            Object.fromEntries(
              keys.map(key => [key, (from[key] ?? null) as AIJson])
            );
          const [before, after] = [pick(block.props), pick(patch)];
          if (!keys.length || same(before, after)) {
            throw new AIError('invalid_request', 'An update changes nothing.');
          }
          if (!values) {
            throw new AIError('invalid_request');
          }
          watch(blockId, own);
          changes.push({
            type: operation.type,
            target: blockId,
            ...labelOf(block),
            before,
            after,
          });
          steps.push(() =>
            handle.updateBlock(
              blockId,
              patch,
              block.flavour === 'affine:callout' ||
                block.flavour === 'affine:latex'
                ? block
                : undefined
            )
          );
          return;
        }
        case 'block.move': {
          const { blockId, expected, to } = operation;
          const block = target(blockId, expected);
          assertOwn(block);
          once(blockId);
          const { parent, flavour } = place(to);
          const whole = listed(blockId);
          if (isInside(parent, new Set([whole, blockId]))) {
            throw new AIError('invalid_request', 'A block cannot hold itself.');
          }
          const kind = String(access.get(whole).get('sys:flavour'));
          if (!editor().store.schema.safeValidate(kind, flavour)) {
            throw new AIError('invalid_request', 'A block does not fit.');
          }
          moved.set(whole, parent);
          const from = access.parent(blockId);
          watch(blockId, own);
          targets.push(() => {
            if (access.parent(blockId) !== from) {
              throw new AIError('conflict');
            }
          });
          changes.push({
            type: operation.type,
            target: blockId,
            ...labelOf(block),
            ...placeOf(to),
            before: { parent: from ?? null },
            after: to,
          });
          steps.push(() => handle.moveBlock(blockId, to));
          return;
        }
        case 'block.delete': {
          const { blockId, expected, recursive = false } = operation;
          const block = target(blockId, expected);
          assertOwn(block);
          once(blockId);
          const below = access.children(access.container(blockId));
          if (!recursive && below.some(id => id !== blockId)) {
            throw new AIError(
              'invalid_request',
              'A block has others below it. Set recursive.'
            );
          }
          watch(blockId, block => tree(block));
          const change: AIChange = {
            type: operation.type,
            target: blockId,
            ...labelOf(block),
            before: null,
            after: null,
          };
          changes.push(change);
          // Without what the plan moves out of it first.
          deletions.push(() => {
            change.before = tree(block, moved);
          });
          // Last, so that others can still be placed beside this one.
          later.push(() => handle.deleteBlock(blockId, { recursive }));
          return;
        }
      }
    };

    const isCanvas = (item: AIEditOperation): item is AICanvasOperation =>
      item.type.startsWith('canvas.');
    const metas = operations.filter(({ type }) => type === 'doc.meta');
    if (metas.length > 1) {
      throw new AIError('invalid_request', 'Use one doc.meta for a document.');
    }
    for (const [index, operation] of operations.entries()) {
      operationAt = `operations.${index}`;
      try {
        if (operation.type === 'text.replace') {
          replaceText(operation);
        } else if (operation.type === 'doc.meta') {
          meta = await prepareMeta(
            context,
            workspace,
            docId,
            operation,
            signal
          );
          await meta.authorize(signal);
          const { title } = meta;
          if (title !== undefined) {
            const current = titleOf(doc);
            if (!current) {
              throw new AIError('unavailable');
            }
            steps.push(() => updateText(titleOf(doc) ?? current, title));
          }
        } else if (!isCanvas(operation)) {
          structure(operation);
        }
      } catch (error) {
        throw editError(error, operationAt);
      }
    }
    const deleted = later.length
      ? operations.flatMap(item =>
          item.type === 'block.delete' ? [item.blockId] : []
        )
      : [];
    if (
      deleted.some(id => {
        const around = access.parent(id);
        for (let at = around; at; at = access.parent(at)) {
          if (deleted.includes(at)) {
            return true;
          }
        }
        return texts.has(id);
      })
    ) {
      throw new AIError('invalid_request', 'A deleted block is named twice.');
    }
    // It would go too, and the user would not have been told.
    const gone = new Set(
      deleted.flatMap(id => [id, listed(id), access.container(id)])
    );
    deletions.forEach(describe => describe());

    const source = (): CanvasSource | undefined => {
      const view = binding.view?.();
      const root =
        view?.mode === 'edgeless' && view.host?.store.spaceDoc === doc
          ? view.host.querySelector<HTMLElement & { gfx?: CanvasSource }>(
              'affine-edgeless-root'
            )
          : undefined;
      if (root?.isConnected && root.gfx) {
        return root.gfx;
      }
      return binding.editor?.(doc)?.gfx ?? storeCanvas(editor().store);
    };
    const tools = () => binding.editor?.(doc)?.canvas ?? binding.canvasTools;
    const rules = () => {
      const gfx = source();
      const canvas = tools();
      if (!gfx || !canvas) {
        throw new AIError('unavailable');
      }
      const none = () => {};
      return canvasElements(
        gfx,
        none,
        none,
        () => ({ Text: editor().Text, canvas }),
        contributions
      );
    };
    let canvas: ReturnType<typeof prepareAICanvas>;
    try {
      canvas = prepareAICanvas(
        {
          handle,
          source,
          tools,
          rules,
          isEdited: id =>
            [...structural, ...used.map(({ id }) => id)].some(block => {
              for (let at = block; at !== id;) {
                const next = access.parent(at);
                if (!next) {
                  return false;
                }
                at = next;
              }
              return true;
            }),
          removedBlock(id) {
            const block = handle.block(id);
            if (!block) {
              return undefined;
            }
            watch(id, block => tree(block));
            return tree(block, moved) as Record<string, unknown>;
          },
        },
        operations.filter(isCanvas)
      );
    } catch (error) {
      throw editError(error, 'a canvas operation');
    }
    // A note of the canvas goes with its blocks too.
    const removed = new Set(canvas?.removed);
    if (deleted.some(id => isInside(id, removed))) {
      throw new AIError('invalid_request', 'A deleted block is named twice.');
    }
    removed.forEach(id => gone.add(id));
    const lost = gone.size && used.find(({ id }) => isInside(id, gone));
    if (lost) {
      throw new AIError(
        'invalid_request',
        `At ${lost.place}. The plan deletes this block or the one around it.`
      );
    }

    const preview: AIDocumentPreview = {
      document: {
        id: docId,
        title:
          workspace.docCollection.meta
            ?.getDocMeta(docId)
            ?.title?.slice(0, 400) ?? docId,
      },
      changes: [
        ...(canvas?.changes ?? []),
        ...[...texts].map(([blockId, { before, edits }]) => ({
          target: blockId,
          before,
          after: textAfter(before, edits),
        })),
        ...changes,
        ...(meta?.changes ?? []),
      ].map(change => ({
        ...change,
        before: copyAIJson(change.before, 1_048_576, 32),
        after: copyAIJson(change.after, 1_048_576, 32),
      })),
      ...(canvas?.preview ? { diagram: canvas.preview } : {}),
    };
    const checkAll = () => {
      check();
      checkTargets();
      canvas?.check();
    };
    checkAll();

    const saved = async () => {
      if (binding.documents) {
        await whenSaved(context, workspace, [docId]);
      }
    };

    return {
      docId,
      preview,
      /** `isQuick` skips what only an edit of the note can change. */
      check(isQuick = false) {
        try {
          if (isQuick && !isChanged) {
            check();
          } else {
            checkAll();
          }
        } catch (error) {
          throw editError(error);
        }
      },
      async validate(signal: AbortSignal) {
        try {
          await validate(signal);
        } catch (error) {
          throw editError(error);
        }
      },
      /** Call `check` right before this. If it throws, nothing is written. */
      write() {
        let written: ReturnType<typeof recordWrite>;
        try {
          // Something can have answered a write of the plan to another note.
          if (isChanged) {
            checkAll();
          }
          written = recordWrite(handle, doc, () => {
            const edits = [...texts.values()].flatMap(({ edits }) => edits);
            if (edits.length) {
              handle.applyTextEdits(
                edits.map(({ blockId, ...edit }) => ({ ...edit, id: blockId }))
              );
            }
            steps.forEach(step => step());
            canvas?.commit();
            later.forEach(step => step());
          });
        } catch (error) {
          throw editError(error);
        }
        const takeBack = (target: Handle) =>
          target.transact(() =>
            restore(
              contentOf(workspace, docId),
              remaining(workspace, docId, written)
            )
          );
        try {
          meta?.write();
        } catch (error) {
          takeBack(handle);
          throw editError(error);
        }
        const undoable = () =>
          (!meta || meta.canUndo()) &&
          canRestore(
            contentOf(workspace, docId),
            remaining(workspace, docId, written)
          );
        return {
          saved,
          /** Takes it back at once. Nobody can have changed it yet. */
          revert() {
            takeBack(handle);
            meta?.undo();
          },
          /** False as soon as someone has changed what this wrote. */
          canUndo() {
            try {
              return (
                binding.workspace === workspace &&
                binding.hasDocument(docId) &&
                undoable()
              );
            } catch {
              return false;
            }
          },
          /** Loads the note again. Then `undo` can run at once, or throws. */
          async openUndo(signal: AbortSignal) {
            const again: Handle = await docsOf(context).get(workspace, docId, {
              signal,
              requireContent: true,
            });
            return {
              canUndo: () => again.canWrite && undoable(),
              undo() {
                takeBack(again);
                meta?.undo();
              },
              dispose: () => again.dispose(),
            };
          },
        };
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw editError(error);
  }
}

export type PreparedDocument = Awaited<ReturnType<typeof prepareDocument>>;
export type WrittenDocument = ReturnType<PreparedDocument['write']>;
