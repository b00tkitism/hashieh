import { deleteBlankLine, type Store } from '@blocksuite/affine/store';
import type * as Y from 'yjs';
import { z } from 'zod';

import {
  blockAccess,
  type BlockEditor,
  type Placement,
  range,
} from './block-access';
import {
  addBlocks,
  changedProps,
  type NewBlock,
  newBlocks,
  type References,
} from './block-types';
import type { Contributions, CustomBlock } from './contributions';
import { customBlockAPI } from './custom-blocks';
import { databaseAPI, type DatabaseContext } from './database';
import { parse, PluginError } from './errors';
import type { TextRun } from './read-blocks';
import { rectangle, tableFlavour, updateTable } from './tables';
import { formatAt } from './text-diff';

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
// Notes and canvases are not content, and the rest of a canvas has an API of its
// own, which knows about locks and connectors.
const fixed = new Set(['affine:page', 'affine:surface', 'affine:note']);

export function blockAPI(
  blocks: Y.Map<Y.Map<unknown>>,
  guard: (write?: boolean) => void,
  active: () => BlockEditor | undefined,
  contributions: Contributions | undefined,
  known: References,
  onDidChange: DatabaseContext['onDidChange']
) {
  const access = blockAccess(blocks, guard, active);
  const { get, text, children, parent, writable, container, position, place } =
    access;
  const custom = customBlockAPI(access, contributions);
  const references = { ...known, types: contributions?.database };
  const flavourOf = (id: string) => String(get(id).get('sys:flavour'));
  /** Whether this plugin registered the block. Others must be native. */
  const isOwn = (id: string) => {
    const flavour = flavourOf(id);
    const own = !!contributions?.blocks.has(flavour);
    const around = own ? undefined : parent(id);
    if (
      !own &&
      (!flavour.startsWith('affine:') ||
        fixed.has(flavour) ||
        (around && flavourOf(around) === 'affine:surface'))
    ) {
      throw new PluginError('invalid', `Unsupported block type: ${flavour}`);
    }
    return own;
  };
  /** The store does not say when a block does not fit there. */
  const assertFits = ({ schema }: Store, flavour: string, at: string) => {
    if (!schema.safeValidate(flavour, at)) {
      throw new PluginError('invalid', `${at} cannot contain ${flavour}`);
    }
  };
  const deleteBlock = (
    id: string,
    options?: { recursive?: boolean; expected?: CustomBlock }
  ) => {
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
    insertBlock(at: string, input: NewBlock, before?: string) {
      const { store, Text } = writable();
      const { parent, flavour, index } = position(at, before);
      const [tree] = newBlocks([input], references, () =>
        store.workspace.idGenerator()
      );
      assertFits(store, tree.flavour, flavour);
      return addBlocks(store, Text, [tree], parent, index)[0];
    },
    updateBlock(id: string, patch: object) {
      const { store } = writable();
      const values = changedProps(flavourOf(id), patch, references);
      if (!store.getBlock(id)) {
        throw new PluginError(
          'unavailable',
          'Wait for the block to mount before updating it'
        );
      }
      if (flavourOf(id) === tableFlavour) {
        if (values.cells) {
          updateTable(get(id), rectangle(values.cells as string[][]), () =>
            store.workspace.idGenerator()
          );
        }
        return;
      }
      store.updateBlock(id, values);
    },
    /** The columns, rows and cells of a database block. */
    database: (id: string) =>
      databaseAPI(
        {
          access,
          deleteBlock: row => deleteBlock(row, { recursive: true }),
          onDidChange,
          types: contributions?.database,
        },
        id
      ),
    moveBlock(id: string, at: string | Placement, before?: string) {
      const { store } = writable();
      isOwn(id);
      const {
        parent: to,
        index,
        blank,
      } = typeof at === 'string'
        ? { ...position(at, before), blank: undefined }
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
      assertFits(
        store,
        moved === id ? model.flavour : flavourOf(moved),
        flavourOf(to)
      );
      store.moveBlocks([model], destination, sibling);
      if (blank && blank.id !== id) {
        deleteBlankLine(blank, id);
      }
    },
    deleteBlock,
  };
}
