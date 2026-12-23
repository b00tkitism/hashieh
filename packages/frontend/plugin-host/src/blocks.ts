import { deleteBlankLine } from '@blocksuite/affine/store';
import type * as Y from 'yjs';
import { z } from 'zod';

import {
  type ActiveEditor,
  blockAccess,
  type Placement,
  range,
} from './block-access';
import type { Contributions, CustomBlock } from './contributions';
import { customBlockAPI } from './custom-blocks';
import { parse, PluginError } from './errors';
import type { TextRun } from './read-blocks';
import { formatAt } from './text-diff';

// Keep this list deliberately narrower than the schema registry. Unknown
// flavours, geometry, references and structured props need a native adapter.
const shapes = {
  'affine:paragraph': z
    .object({
      type: z
        .enum(['text', 'quote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
        .optional(),
    })
    .strict(),
  'affine:list': z
    .object({
      type: z.enum(['bulleted', 'numbered', 'todo', 'toggle']).optional(),
      checked: z.boolean().optional(),
    })
    .strict(),
  'affine:code': z.object({ language: z.string().max(80).optional() }).strict(),
};
const marks = z
  .object({
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    code: z.boolean().optional(),
    link: z
      .string()
      .max(4096)
      .url()
      .regex(/^(?:https?:|mailto:)/i)
      .nullable()
      .optional(),
  })
  .strict();
type Input = {
  flavour: string;
  text?: string;
  props?: Record<string, unknown>;
};
type Inherit = 'none' | 'left' | 'replaced';
type TextEdit = {
  id: string;
  start: number;
  expected: string;
  replacement: string;
  inherit?: Inherit;
};
function checkInherit(inherit: Inherit = 'none') {
  if (!['none', 'left', 'replaced'].includes(inherit)) {
    throw new PluginError('invalid', 'Unknown inherit mode');
  }
}
function replace(
  content: Y.Text,
  start: number,
  length: number,
  value: string,
  inherit: Inherit = 'none'
) {
  if (value) {
    const source = inherit === 'replaced' && length ? start : start - 1;
    const style = inherit === 'none' ? {} : formatAt(content, source);
    content.insert(start, value, style);
  }
  if (length) {
    content.delete(start + value.length, length);
  }
}
const props = (flavour: string, values: unknown) => {
  if (!Object.hasOwn(shapes, flavour)) {
    throw new PluginError('invalid', 'Unsupported block type');
  }
  return parse<Record<string, unknown>>(
    shapes[flavour as keyof typeof shapes],
    values
  );
};

/** A checked block for a new note, with the blocks below it. */
export type NewBlockTree = {
  flavour: string;
  text: string;
  props: Record<string, unknown>;
  children: NewBlockTree[];
};
const deepest = 100;

export function newBlocks(input: unknown, depth = 0): NewBlockTree[] {
  if (!Array.isArray(input)) {
    throw new PluginError('invalid', 'Expected a list of blocks');
  }
  if (depth > deepest) {
    throw new PluginError('limit', `Blocks nest deeper than ${deepest}`);
  }
  return input.map((block: Partial<Input> & { children?: unknown }) => {
    const { flavour, text = '', children = [] } = block ?? {};
    const values = props(String(flavour), block?.props ?? {});
    if (typeof text !== 'string') {
      throw new PluginError('invalid', 'Expected text');
    }
    const nested = newBlocks(children, depth + 1);
    if (nested.length && flavour === 'affine:code') {
      throw new PluginError('invalid', 'A code block has no blocks below it');
    }
    return { flavour: String(flavour), text, props: values, children: nested };
  });
}

export function blockAPI(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => ActiveEditor | undefined,
  contributions?: Contributions
) {
  const access = blockAccess(blocks, guard, active);
  const { get, text, children, parent, writable, container, position, place } =
    access;
  const custom = customBlockAPI(access, contributions);
  /** Whether this plugin registered the block. Others must be native. */
  const isOwn = (id: string) => {
    const flavour = String(get(id).get('sys:flavour'));
    const own = !!contributions?.blocks.has(flavour);
    if (!own) {
      props(flavour, {});
    }
    return own;
  };
  return {
    ...custom,
    parent,
    // Validate the entire batch before touching Yjs, so that a plugin can
    // catch the error and go on. Offsets refer to the original text, so apply
    // edits from right to left within each block.
    applyTextEdits(edits: TextEdit[]) {
      guard(true);
      const groups = new Map<Y.Text, TextEdit[]>();
      for (const edit of edits) {
        const content = text(edit.id);
        const group = groups.get(content) ?? [];
        group.push({ ...edit });
        groups.set(content, group);
      }
      for (const [content, group] of groups) {
        let boundary = Infinity;
        const original = content.toString();
        if (original.length !== content.length) {
          throw new PluginError('invalid', 'Text contains inline embeds');
        }
        for (const { start, expected, replacement, inherit } of group.sort(
          (a, b) => b.start - a.start
        )) {
          checkInherit(inherit);
          if (typeof expected !== 'string' || typeof replacement !== 'string') {
            throw new PluginError('invalid', 'Expected text');
          }
          range(content, start, expected.length);
          if (start === boundary || start + expected.length > boundary) {
            throw new PluginError('invalid', 'Overlapping edits');
          }
          if (original.slice(start, start + expected.length) !== expected) {
            throw new PluginError('stale', 'Text changed');
          }
          boundary = start;
        }
      }
      for (const [content, group] of groups) {
        for (const { start, expected, replacement, inherit } of group) {
          replace(content, start, expected.length, replacement, inherit);
        }
      }
    },
    textRuns(id: string): TextRun[] {
      guard();
      const runs: TextRun[] = text(id).toDelta();
      // Do not hand out Yjs attribute objects or inline models.
      return JSON.parse(JSON.stringify(runs));
    },
    replaceText(
      id: string,
      start: number,
      length: number,
      value: string,
      options?: { inherit?: Inherit }
    ) {
      guard(true);
      const content = text(id);
      range(content, start, length);
      if (typeof value !== 'string') {
        throw new PluginError('invalid', 'Expected text');
      }
      checkInherit(options?.inherit);
      replace(content, start, length, value, options?.inherit);
    },
    formatText(
      id: string,
      start: number,
      length: number,
      style: z.input<typeof marks>
    ) {
      guard(true);
      const content = text(id);
      range(content, start, length);
      const attributes = Object.fromEntries(
        Object.entries(parse(marks, style)).map(([key, value]) => [
          key,
          value || null,
        ])
      );
      if (length) {
        content.format(start, length, attributes);
      }
    },
    insertBlock(parent: string, input: Input, before?: string) {
      const { store, Text } = writable();
      const index = position(parent, before);
      const values = props(input.flavour, input.props ?? {});
      if (input.text !== undefined && typeof input.text !== 'string') {
        throw new PluginError('invalid', 'Expected text');
      }
      return store.addBlock(
        input.flavour,
        { ...values, text: new Text(input.text ?? '') },
        container(parent),
        index
      );
    },
    updateBlock(id: string, patch: Record<string, unknown>) {
      const { store } = writable();
      const values = props(String(get(id).get('sys:flavour')), patch);
      if (!store.getBlock(id)) {
        throw new PluginError(
          'unavailable',
          'Wait for the block to mount before updating it'
        );
      }
      store.updateBlock(id, values);
    },
    moveBlock(id: string, at: string | Placement, before?: string) {
      const { store } = writable();
      isOwn(id);
      const {
        parent: to,
        index,
        blank,
      } = typeof at === 'string'
        ? {
            parent: container(at),
            index: position(at, before),
            blank: undefined,
          }
        : place(at);
      // A custom block moves together with the hidden paragraph around it.
      const moved = store.getMirror(id)?.id ?? id;
      const next = children(to).at(index);
      if (next === moved || (moved !== id && next === id)) {
        return;
      }
      const seen = new Set([id, container(id)]);
      for (
        let ancestor: string | undefined = to;
        ancestor;
        ancestor = parent(ancestor)
      ) {
        if (seen.has(ancestor)) {
          throw new PluginError('invalid', 'Cannot create a cycle');
        }
        seen.add(ancestor);
      }
      const model = store.getBlock(id)?.model;
      const destination = store.getBlock(to)?.model;
      const sibling = next ? store.getBlock(next)?.model : null;
      if (!model || !destination || (next && !sibling) || !parent(id)) {
        throw new PluginError('unavailable', 'Missing block model');
      }
      store.moveBlocks([model], destination, sibling);
      if (blank && blank.id !== id) {
        deleteBlankLine(blank, id);
      }
    },
    deleteBlock(
      id: string,
      options?: { recursive?: boolean; expected?: CustomBlock }
    ) {
      const { store } = writable();
      const own = isOwn(id);
      if (options?.expected) {
        const current = own ? custom.customBlock(id) : undefined;
        if (!current) {
          throw new PluginError(
            'invalid',
            'Only a custom block can be compared with an expected one'
          );
        }
        contributions?.assertUnchanged(current, options.expected);
        // Reading it ran code of the plugin, which can close the note.
        guard(true);
      }
      if (!parent(id)) {
        throw new PluginError('invalid', 'Cannot remove a root');
      }
      const below = container(id);
      // The block itself is in there too, if that is another one.
      const others = children(below).length - (below === id ? 0 : 1);
      if (others && options?.recursive !== true) {
        throw new PluginError(
          'invalid',
          'Block has children; request recursive deletion explicitly'
        );
      }
      store.deleteBlock(id);
    },
  };
}
