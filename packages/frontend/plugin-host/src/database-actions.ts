import { I18n } from '@affine/i18n';
import {
  type DataViewMenuTarget,
  registerDataViewMenu,
} from '@blocksuite/affine/blocks/database';
import { z } from 'zod';

import { type AccessContext, denied, revisionScope } from './access-session';
import {
  invokeDatabaseAction,
  type MenuRegistration,
  menuSession,
  readMenu,
  writeMenu,
} from './database-actions-access';
import { capture, editable, menuLocation } from './database-actions-target';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { type Entry, isEnabled } from './plugin';
import { notify } from './ui';

const action = z
  .object({
    command: z
      .string()
      .max(160)
      .regex(/^[\w.-]+$/),
    target: z.enum(['row', 'cell']),
    write: z.boolean().optional(),
  })
  .strict();
export type DatabaseAction = z.infer<typeof action>;
type Registration = MenuRegistration & { name: string };
type Registry = {
  actions: Map<string, Registration>;
  refresh(): void;
  dispose(): void;
};
const registries = new WeakMap<Host, Registry>();
const scopes = new WeakMap<Entry, ReturnType<typeof revisionScope>>();

function registryFor(host: Host) {
  const existing = registries.get(host);
  if (existing) return existing;
  const actions = new Map<string, Registration>();
  const menu = registerDataViewMenu({
    label(view, columnId) {
      const location = menuLocation(host, view);
      if (!location) return;
      for (const row of actions.values()) {
        if (!row.active()) continue;
        if (
          row.write &&
          (!editable(host, view, row.kind === 'cell' ? columnId : undefined) ||
            host.binding.access?.known(location.workspace, location.docId)
              .write === 'denied')
        )
          continue;
        return I18n['com.affine.plugins.database-more-actions']();
      }
      return;
    },
    actions(target) {
      return databaseActionItems(host, target).map(({ group, name, run }) => ({
        group,
        name,
        select: () => {
          void run().catch(() =>
            notify(I18n['com.affine.plugins.action-unavailable']())
          );
        },
      }));
    },
  });
  const active = host.binding.activeChanged.subscribe(menu.refresh);
  const permissions = host.binding.accessChanged.subscribe(menu.refresh);
  const registry = {
    actions,
    refresh: menu.refresh,
    dispose() {
      active();
      permissions();
      menu.dispose();
      registries.delete(host);
    },
  };
  registries.set(host, registry);
  return registry;
}

export function registerDatabaseAction(
  context: AccessContext,
  input: DatabaseAction
) {
  const { host, entry, check } = context;
  readMenu.forEach(check);
  const {
    command,
    target: kind,
    write = false,
  } = parse<DatabaseAction>(action, input);
  if (write) check('workspace.write');
  const spec = host.actions.get(command);
  const token = host.commandRegistration(command);
  if (
    !spec ||
    !token ||
    !host.ownsCommand(entry, command) ||
    spec.editor ||
    spec.docs ||
    spec.menus ||
    !spec.title.trim() ||
    spec.title.length > 100 ||
    /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
      spec.title
    )
  )
    throw new PluginError(
      'invalid',
      'Expected an owned command with a plain title and direct handler'
    );
  const key = kind + ':' + command;
  const { lifetime, manifest } = entry;
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    lifetime.signal,
    ...(write ? writeMenu : readMenu).map(name =>
      host.grants.signal(entry, name)
    ),
  ]);
  const registry = registryFor(host);
  const { actions } = registry;
  if (actions.has(key))
    throw new PluginError('conflict', 'Database action already registered');
  if (
    actions.size >= 64 ||
    [...actions.values()].filter(r => r.context.entry === entry).length >= 16
  )
    throw new PluginError('limit', 'Too many database actions');
  const scope = scopes.get(entry) ?? revisionScope(context, 'editor.observe');
  scopes.set(entry, scope);
  const title = spec.title;
  const record: Registration = {
    context,
    command,
    kind,
    write,
    scope,
    signal,
    name: title + ' · ' + manifest.id,
    active: () =>
      !signal.aborted &&
      isEnabled(entry.status) &&
      host.entries.get(manifest.id) === entry &&
      host.ownsCommand(entry, command) &&
      host.commandRegistration(command) === token &&
      host.actions.get(command) === spec &&
      spec.title === title,
  };
  actions.set(key, record);
  const stop = host.commandRemoved.subscribe(id => {
    if (command === id) controller.abort();
  });
  const sub = lifetime.add(() => {
    stop();
    signal.removeEventListener('abort', sub.dispose);
    actions.delete(key);
    controller.abort();
    if (actions.size) registry.refresh();
    else registry.dispose();
  }, 'database-action');
  signal.addEventListener('abort', sub.dispose, { once: true });
  if (signal.aborted) sub.dispose();
  else registry.refresh();
  return sub;
}

type Item = { group: string; name: string; run: () => Promise<unknown> };

/** Only host metadata is used to paint a native menu. Retain one selection
 * for this menu only. No plugin receives IDs until a fresh check succeeds. */
export function databaseActionItems(
  host: Host,
  point: DataViewMenuTarget
): Item[] {
  const registry = registries.get(host);
  if (!registry) return [];
  let snapshot: ReturnType<typeof capture>;
  try {
    snapshot = capture(host, point);
  } catch {
    return [];
  }
  const items: Item[] = [];
  let used = false;
  for (const record of registry.actions.values()) {
    const { kind, write, name } = record;
    if (
      !record.active() ||
      (kind === 'cell' && !snapshot.columnId) ||
      (write && !snapshot.writable(kind))
    )
      continue;
    try {
      const session = menuSession(record, snapshot);
      try {
        const version = record.scope(session);
        items.push({
          name,
          group:
            kind === 'cell'
              ? I18n['com.affine.plugins.database-cell-actions']()
              : I18n['com.affine.plugins.database-row-actions'](),
          async run() {
            if (used) throw denied();
            used = true;
            return invokeDatabaseAction(record, snapshot, version);
          },
        });
      } finally {
        session.dispose();
      }
    } catch {
      // A stale grant or account contributes nothing.
    }
  }
  return items;
}
