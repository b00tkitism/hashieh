import type * as Y from 'yjs';
import { z } from 'zod';

import { type ActiveEditor, blockAccess, range } from './block-access';
import type { Contributions } from './contributions';
import { customBlockAPI } from './custom-blocks';
import { parse, PluginError } from './errors';
import type { TextRun } from './read-blocks';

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
type TextEdit = {
  id: string;
  start: number;
  expected: string;
  replacement: string;
};
const props = (flavour: string, values: unknown) => {
  if (!Object.hasOwn(shapes, flavour)) {
    throw new PluginError('invalid', 'Unsupported block type');
  }
  return parse<Record<string, unknown>>(
    shapes[flavour as keyof typeof shapes],
    values
  );
};

export function blockAPI(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => ActiveEditor | undefined,
  contributions?: Contributions
) {
  const access = blockAccess(blocks, guard, active);
  const { get, text, children, parent, writable, position } = access;
  return {
    ...customBlockAPI(access, contributions),
    parent,
    // Validate the entire batch before touching Yjs: a thrown transaction
    // callback does not roll back earlier writes. Offsets refer to the
    // original text, so apply edits from right to left within each block.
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
        for (const { start, expected, replacement } of group.sort(
          (a, b) => b.start - a.start
        )) {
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
        for (const { start, expected, replacement } of group) {
          if (expected.length) {
            content.delete(start, expected.length);
          }
          if (replacement) {
            content.insert(start, replacement, {});
          }
        }
      }
    },
    textRuns(id: string): TextRun[] {
      guard();
      const runs: TextRun[] = text(id).toDelta();
      // Do not hand out Yjs attribute objects or inline models.
      return JSON.parse(JSON.stringify(runs));
    },
    replaceText(id: string, start: number, length: number, value: string) {
      guard(true);
      const content = text(id);
      range(content, start, length);
      if (typeof value !== 'string') {
        throw new PluginError('invalid', 'Expected text');
      }
      if (length) {
        content.delete(start, length);
      }
      if (value) {
        content.insert(start, value, {});
      }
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
        parent,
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
    moveBlock(id: string, to: string, before?: string) {
      const { store } = writable();
      props(String(get(id).get('sys:flavour')), {});
      position(to, before);
      if (before === id) {
        return;
      }
      const seen = new Set([id]);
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
      const sibling = before ? store.getBlock(before)?.model : null;
      if (!model || !destination || (before && !sibling) || !parent(id)) {
        throw new PluginError('unavailable', 'Missing block model');
      }
      store.moveBlocks([model], destination, sibling);
    },
    deleteBlock(id: string, options?: { recursive?: boolean }) {
      const { store } = writable();
      props(String(get(id).get('sys:flavour')), {});
      if (!parent(id)) {
        throw new PluginError('invalid', 'Cannot remove a root');
      }
      if (children(id).length && options?.recursive !== true) {
        throw new PluginError(
          'invalid',
          'Block has children; request recursive deletion explicitly'
        );
      }
      store.deleteBlock(id);
    },
  };
}
