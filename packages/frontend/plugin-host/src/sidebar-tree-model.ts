import { z } from 'zod';

import type { AccessContext } from './access-session';
import { parse, PluginError } from './errors';
import { icon } from './manifest';
import type { PluginPreferences } from './preferences';

const key = z.string().regex(/^[A-Za-z0-9_-][\w.-]{0,63}$/);
const command = z.string().regex(/^[\w.-]{1,160}$/);
const label = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]+$/u);

const spec = z
  .object({
    id: key,
    label,
    items: z.unknown(),
  })
  .strict();
const item = z
  .object({
    id: key,
    label,
    icon: icon.optional(),
    count: z.number().int().min(0).max(999999999).optional(),
    badge: label.max(24).optional(),
    command: command.optional(),
    actions: z.array(command).max(4).optional(),
    draggable: z.boolean().optional(),
    drop: command.optional(),
    dropNote: command.optional(),
    expanded: z.boolean().optional(),
    children: z.unknown().optional(),
  })
  .strict();
type ParsedItem = z.infer<typeof item>;
export type SidebarItem = Omit<ParsedItem, 'actions' | 'children'> & {
  parent?: SidebarItem;
  actions: { command: string; title: string }[];
  children: SidebarItem[];
};

export const treeHeader = (input: unknown) =>
  parse<z.infer<typeof spec>>(spec, input);
const invalid = () => new PluginError('invalid', 'Invalid sidebar tree entry');
const limit = () =>
  new PluginError(
    'limit',
    'Sidebar trees allow up to 128 entries and six levels'
  );

/** Validate one bounded level at a time so recursive input, even a cyclic
 * object, can never exhaust the stack or reach a React render. */
export function treeItems(context: AccessContext, input: unknown) {
  const { host, entry } = context;
  const byId = new Map<string, SidebarItem>();
  const commands = new Map<string, { title: string; valid(): boolean }>();
  let notes = false;
  const owned = (id: string) => {
    const existing = commands.get(id);
    if (existing) return existing.title;
    const token = host.commandRegistration(id);
    const record = host.actions.get(id);
    if (
      !record ||
      !token ||
      !host.ownsCommand(entry, id) ||
      record.editor ||
      record.docs ||
      record.menus ||
      !label.safeParse(record.title).success
    )
      throw invalid();
    const title = record.title;
    commands.set(id, {
      title,
      valid: () =>
        host.commandRegistration(id) === token &&
        host.ownsCommand(entry, id) &&
        host.actions.get(id) === record &&
        record.title === title,
    });
    return title;
  };
  const walk = (
    values: unknown,
    parent?: SidebarItem,
    depth = 1
  ): SidebarItem[] => {
    if (!Array.isArray(values)) throw invalid();
    if (values.length + byId.size > 128 || (depth > 6 && values.length))
      throw limit();
    const entries: SidebarItem[] = [];
    for (const value of values) {
      if (byId.size >= 128) throw limit();
      const {
        actions = [],
        children = [],
        ...fields
      } = parse<ParsedItem>(item, value);
      if (byId.has(fields.id) || new Set(actions).size !== actions.length)
        throw invalid();
      const row: SidebarItem = {
        ...fields,
        parent,
        children: [],
        actions: actions.map(command => ({ command, title: owned(command) })),
      };
      if (row.command) owned(row.command);
      if (row.drop) owned(row.drop);
      if (row.dropNote) {
        context.check('notes.read');
        notes = true;
        owned(row.dropNote);
      }
      byId.set(row.id, row);
      row.children = walk(children, row, depth + 1);
      if (
        !row.children.length &&
        !row.command &&
        !row.drop &&
        !row.dropNote &&
        !row.draggable &&
        !row.actions.length
      )
        throw invalid();
      entries.push(row);
    }
    return entries;
  };
  const roots = walk(input);
  return { roots, byId, commands, notes };
}

/** Neither external files nor other trees are sources. A subtree cannot be
 * dropped into itself, even when activated by touch or the keyboard. */
export function canDropItem(
  source: SidebarItem | undefined,
  target: SidebarItem
) {
  if (!source?.draggable || !target.drop) return false;
  for (
    let parent: SidebarItem | undefined = target;
    parent;
    parent = parent.parent
  ) {
    if (parent === source) return false;
  }
  return true;
}

type Storage = ReturnType<PluginPreferences['sidebarStorage']>;
const saved = z
  .array(
    z.tuple([
      z.string().max(2048),
      z.array(z.tuple([key, z.boolean()])).max(128),
    ])
  )
  .max(32);

/** Store only branch IDs and the user's choices. A bounded history keeps
 * expansion through a refresh or reload, including temporarily hidden items. */
export function expansion(storage: Storage, scope: string) {
  const read = () => {
    try {
      const parsed = saved.safeParse(storage.get());
      if (parsed.success) return parsed.data;
    } catch {
      // Device storage can be disabled. Keep this mount's choices in memory.
    }
    return [];
  };
  const state = new Map(read().find(([name]) => name === scope)?.[1]);
  const open = (row: SidebarItem) => state.get(row.id) ?? row.expanded ?? false;
  return {
    open,
    toggle(row: SidebarItem) {
      const visible = !open(row);
      state.delete(row.id);
      if (state.size >= 128) {
        const oldest = state.keys().next();
        if (!oldest.done) state.delete(oldest.value);
      }
      state.set(row.id, visible);
      try {
        const others = read()
          .filter(([name]) => name !== scope)
          .slice(-31);
        storage.set([...others, [scope, [...state]]]);
      } catch {
        // Keep navigation working even when the device is full.
      }
    },
  };
}
