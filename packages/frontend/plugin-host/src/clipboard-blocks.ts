import type { EditorHost } from '@blocksuite/affine/std';
import {
  type BlockSnapshot,
  type SliceSnapshot,
  SliceSnapshotSchema,
  wrapFakeNote,
} from '@blocksuite/affine/store';
import { z } from 'zod';

import type { AccessContext } from './access-session';
import { BlockTree } from './block-tree';
import { isComposingIn } from './caret';
import {
  clipboardContent,
  clipboardText,
  type Content,
  escapeText,
  tooLarge,
  unsupported,
} from './clipboard-rich';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import type { NativePage } from './native-page';
import { validId } from './reviewed-note';
import { blockRevision, isSameSelection, type Target } from './targets';

const invalid = () =>
  new PluginError('invalid', 'Select text or distinct blocks in one page');
const alignment = z.enum(['left', 'center', 'right']).optional();
const flag = z.boolean().optional();
const key = z.string().regex(/^[A-Za-z0-9_-]{43}=$/);
const caption = z.string().max(4096).optional();
const dimension = z.number().finite().min(0).max(100000).optional();
const fields = new Map<string, z.ZodRawShape>([
  [
    'affine:paragraph',
    {
      type: z.enum(['text', 'quote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']),
      textAlign: alignment,
      collapsed: flag,
    },
  ],
  [
    'affine:list',
    {
      type: z.enum(['bulleted', 'numbered', 'todo', 'toggle']),
      textAlign: alignment,
      checked: flag,
      collapsed: flag,
      order: z.number().int().safe().nullable().optional(),
    },
  ],
  [
    'affine:code',
    {
      language: z.string().max(128).nullable().optional(),
      caption,
      wrap: flag,
      preview: flag,
      lineNumber: flag,
      collapsed: flag,
    },
  ],
  ['affine:divider', {}],
  ['affine:latex', { latex: z.string().max(10000) }],
  [
    'affine:image',
    {
      sourceId: key,
      caption,
      textAlign: alignment,
      size: z.number().int().min(-1).safe().optional(),
      width: dimension,
      height: dimension,
      rotate: z.number().finite().optional(),
    },
  ],
  [
    'affine:attachment',
    {
      sourceId: key,
      caption,
      name: z.string().min(1).max(1000),
      size: z.number().int().nonnegative().safe(),
      type: z.string().max(256),
      embed: flag,
      style: z
        .enum(['horizontalThin', 'cubeThick', 'pdf', 'citation'])
        .optional(),
      footnoteIdentifier: z.string().max(512).nullable().optional(),
    },
  ],
]);

function properties(
  content: Content,
  page: NativePage,
  id: string,
  flavour: string,
  span?: Target
) {
  const shape = fields.get(flavour);
  if (!shape) throw unsupported();
  const record = page.api.get(id);
  const props: Record<string, unknown> = {};
  // Never send block records, comment IDs, authors, or unrecognized extras
  // across the system clipboard. A text range does not select a caption.
  for (const field of Object.keys(shape)) {
    if (span && (field === 'caption' || field === 'collapsed')) continue;
    const value = record.get('prop:' + field);
    if (value !== undefined) props[field] = value;
  }
  if (!z.object(shape).safeParse(props).success) throw unsupported();
  if (['affine:paragraph', 'affine:list', 'affine:code'].includes(flavour)) {
    const text = page.api.text(id);
    props.text = clipboardText(content, text, span);
    if (
      span &&
      text.toString().slice(span.offset, span.offset + span.length) !==
        span.selected
    )
      throw stale();
  } else {
    if (span) throw unsupported();
    let label = '——';
    if (flavour === 'affine:image' || flavour === 'affine:attachment') {
      const key = String(props.sourceId);
      const name = typeof props.name === 'string' ? props.name : key;
      if (content.files.length >= 8) throw tooLarge();
      const bytes = props.size;
      content.files.push({
        key,
        name,
        ...(typeof props.type === 'string' && { mime: props.type }),
        ...(typeof bytes === 'number' && bytes >= 0 && { size: bytes }),
      });
      label = (typeof props.caption === 'string' && props.caption) || name;
    } else if (flavour === 'affine:latex') label = String(props.latex);
    content.characters += label.length;
    if (content.characters > 131072) throw tooLarge();
    content.text.push(label);
    content.html.push('<p>' + escapeText(label) + '</p>');
  }
  return props;
}

export type LiveSelection = { editor: EditorHost; targets: Target[] };

export function liveSelection({ host, check }: AccessContext): LiveSelection {
  check('notes.read');
  check('clipboard.copy');
  check('editor.observe');
  const editor = host.input.current();
  if (!editor?.isConnected) throw unsupported();
  if (isComposingIn(editor))
    throw new PluginError('busy', 'Finish typing before copying');
  const targets = host.actions.read();
  if (
    !targets.length ||
    (targets.length === 1 && targets[0].kind === 'text' && !targets[0].length)
  )
    throw invalid();
  if (targets.length > 64) throw tooLarge();
  return { editor, targets };
}

export function sameEditor(
  { host }: AccessContext,
  page: NativePage,
  live: LiveSelection
) {
  const { editor } = live;
  const { binding } = host;
  if (
    !editor.isConnected ||
    editor !== host.input.current() ||
    editor.store.spaceDoc !== page.note.body ||
    editor.store.id !== page.note.id ||
    binding.activeDocId !== page.note.id ||
    binding.editor?.(page.note.body)?.store !== editor.store ||
    isComposingIn(editor)
  )
    throw stale();
}

function checkTargets(
  context: AccessContext,
  page: NativePage,
  live: LiveSelection
) {
  sameEditor(context, page, live);
  const { editor, targets } = live;
  if (!isSameSelection(targets, context.host.actions.read())) throw stale();
  for (const at of targets) {
    if (!['text', 'block', 'image'].includes(at.kind)) throw unsupported();
    const block = editor.view.getBlock(at.id);
    if (
      !block?.isConnected ||
      block.host !== editor ||
      block.viewType !== 'display' ||
      block.closest('editor-host') !== editor ||
      block.closest('affine-page-root')?.closest('editor-host') !== editor ||
      at.doc !== page.note.id ||
      at.workspace !== page.session.workspace.id ||
      at.flavour !== page.api.get(at.id).get('sys:flavour') ||
      at.revision !== blockRevision(page.api.blocks, at.id)
    )
      throw stale();
  }
}

/** Resolve one unambiguous path per block. Cache sibling membership while
 * inspecting a large outline so 64 selected lines only scan it once. */
function locations(page: NativePage) {
  const { api } = page;
  if (api.blocks.size > 200000) throw tooLarge();
  const tree = BlockTree.of(api.blocks);
  const children = new Map<string, Set<string>>();
  let budget = 200000;
  function parent(id: string) {
    const parents = tree.parentsOf(id);
    const holder = parents[0];
    if (parents.length !== 1 || !validId(holder)) throw unsupported();
    if (!children.has(holder)) {
      const siblings = api.children(holder);
      budget -= siblings.length;
      if (budget < 0) throw tooLarge();
      const ids = new Set(siblings);
      if (ids.size !== siblings.length) throw unsupported();
      children.set(holder, ids);
    }
    if (!children.get(holder)?.has(id)) throw unsupported();
    return holder;
  }
  return (id: string) => {
    const path = [];
    let holder = parent(id);
    while (path.length <= 32) {
      const block = api.get(holder);
      if (block.get('sys:id') !== holder) throw unsupported();
      path.push(holder);
      const flavour = block.get('sys:flavour');
      if (flavour === 'affine:note') {
        if (
          block.get('prop:displayMode') === 'edgeless' ||
          parent(holder) !== tree.page
        )
          throw unsupported();
        return path;
      }
      if (
        !['affine:paragraph', 'affine:list', 'affine:callout'].includes(
          String(flavour)
        )
      )
        throw unsupported();
      holder = parent(holder);
    }
    throw tooLarge();
  };
}

export function copySlice(
  context: AccessContext,
  page: NativePage,
  selection: LiveSelection | string[]
) {
  const { workspace } = page.session;
  const pageId = page.note.id;
  const { api } = page;
  const document = workspace.docCollection.docs.get(pageId);
  const { binding } = context.host;
  if (!document) throw stale();
  const editor =
    binding.editor?.(page.note.body) ?? binding.notes.editor(document);
  if (!editor || editor.store.spaceDoc !== page.note.body) throw unsupported();
  const { store } = editor;
  const live = Array.isArray(selection) ? undefined : selection;
  if (live) checkTargets(context, page, live);
  const ids = Array.isArray(selection)
    ? selection
    : selection.targets.map(t => t.id);
  if (!ids.length || new Set(ids).size !== ids.length) throw invalid();
  const rich = !!live?.targets.some(at => at.kind === 'text');
  const selected = new Set(ids);
  const path = locations(page);
  const content = clipboardContent();
  const blocks = new Map<string, BlockSnapshot>();
  function visit(
    id: string,
    depth: number,
    container?: string,
    span?: Target
  ): BlockSnapshot {
    if (depth > 16 || blocks.size >= 64) throw tooLarge();
    if (!validId(id) || blocks.has(id)) throw invalid();
    const row = api.get(id);
    const flavour = String(row.get('sys:flavour'));
    const schema = store.schema.get(flavour);
    const holder = path(id)[0];
    if (
      !schema ||
      !fields.has(flavour) ||
      schema.version !== row.get('sys:version') ||
      row.get('sys:id') !== id ||
      !store.isEditable(id) ||
      (container && holder !== container) ||
      !store.schema.safeValidate(
        flavour,
        String(api.get(holder).get('sys:flavour'))
      )
    )
      throw unsupported();
    const block: BlockSnapshot = {
      type: 'block',
      id,
      flavour,
      version: schema.version,
      children: [],
      props: properties(content, page, id, flavour, span),
    };
    blocks.set(id, block);
    if (!rich) {
      const children = api.children(id);
      if (children.length > 64) throw tooLarge();
      block.children = children.map(child => visit(child, depth + 1, id));
    }
    return block;
  }
  const roots: BlockSnapshot[] = [];
  for (const [i, id] of ids.entries()) {
    const parents = path(id);
    if (!rich && parents.some(parent => selected.has(parent))) {
      if (!live) throw invalid();
      continue;
    }
    const at = live?.targets[i];
    if (
      rich &&
      at?.kind !== 'text' &&
      ![
        'affine:attachment',
        'affine:image',
        'affine:latex',
        'affine:divider',
      ].includes(at?.flavour ?? '')
    )
      throw unsupported();
    const block = visit(id, 0, undefined, at?.kind === 'text' ? at : undefined);
    const parent = rich && blocks.get(parents[0]);
    if (parent) parent.children.push(block);
    else roots.push(block);
  }
  if (!roots.length || ids.some(id => !blocks.has(id))) throw unsupported();
  for (const footnote of content.footnotes) {
    const file = content.files.find(
      item => item.key === footnote.key && item.mime !== undefined
    );
    if (!file) throw unsupported();
    content.characters += file.name.length + (file.mime?.length ?? 0);
    if (content.characters > 131072) throw tooLarge();
    footnote.bind(file);
  }
  const snapshot: SliceSnapshot = {
    type: 'slice',
    workspaceId: workspace.id,
    pageId,
    content: roots,
  };
  // Match BaseAdapter.fromSlice. The native paste middleware removes this shell.
  wrapFakeNote(snapshot);
  if (!SliceSnapshotSchema.safeParse(snapshot).success) throw unsupported();
  if (JSON.stringify(snapshot).length > 524288) throw tooLarge();
  return {
    snapshot,
    ids: [...blocks.keys()],
    files: content.files,
    targets: [...content.references],
    referencedBlocks: content.referencedBlocks,
    links: [...content.links],
    text: content.text.join('\n'),
    html: content.html.join(''),
  };
}
