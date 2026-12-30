import { type AccessContext, denied, openAccess } from './access-session';
import { PluginError } from './errors';
import type { Host } from './host';
import { abortable, Signal } from './lifetime';
import { isEnabled } from './plugin';
import type { PluginPreferences } from './preferences';
import { noteAvailable, sendNote } from './sidebar-tree-access';
import {
  canDropItem,
  expansion,
  type SidebarItem,
  treeHeader,
  treeItems,
} from './sidebar-tree-model';
import type { WorkspaceInfo } from './workspace';

export type SidebarIntent =
  | { kind: 'open' }
  | { kind: 'action'; command: string }
  | { kind: 'drop'; source: SidebarItem }
  | { kind: 'note'; docId: string; current: boolean };

export interface SidebarTreeView {
  owner: string;
  id: string;
  label: string;
  items: SidebarItem[];
  visible(item: SidebarItem): boolean;
  open(item: SidebarItem): boolean;
  toggle(item: SidebarItem): void;
  canUseNote(item: SidebarItem, id: string): boolean;
  currentNote(item: SidebarItem): string | undefined;
  send(item: SidebarItem, intent: SidebarIntent): Promise<void>;
}

class SidebarRegistry {
  readonly trees = new Map<string, SidebarTreeView>();
  readonly changed = new Signal<void>();
  revision = 0;
  readonly refresh = () => {
    this.revision++;
    this.changed.emit();
  };
  readonly snapshot = () => this.revision;
}

const registries = new WeakMap<Host, SidebarRegistry>();
export function sidebarRegistry(host: Host) {
  let registry = registries.get(host);
  if (!registry) {
    registry = new SidebarRegistry();
    registries.set(host, registry);
  }
  return registry;
}

const closed = () => new PluginError('closed', 'This sidebar tree has closed');
const stale = () => new PluginError('stale', 'This sidebar action expired');

export function registerSidebarTree(
  context: AccessContext,
  preferences: PluginPreferences,
  ws: WorkspaceInfo,
  spec: unknown,
  authorize: () => void
) {
  authorize();
  const { host, entry } = context;
  const { manifest, lifetime } = entry;
  const owner = manifest.id;
  const { id, label, items } = treeHeader(spec);
  let model = treeItems(context, items);
  const registry = sidebarRegistry(host);
  const { trees } = registry;
  const key = owner + '/' + id;
  if (trees.has(key))
    throw new PluginError('conflict', 'Sidebar tree already registered');
  if (
    trees.size >= 16 ||
    [...trees.values()].filter(tree => tree.owner === owner).length >= 4
  )
    throw new PluginError('limit', 'Too many sidebar trees');
  const end = new AbortController();
  // Extension-authored entries have no host data. A note target additionally
  // holds a continuous read grant and checks the chosen note at dispatch.
  const session = openAccess(context, ws, [], end.signal, true);
  const { workspace } = session;
  const account = host.dataAccount;
  const workspaceId = workspace.id;
  const branches = expansion(
    preferences.sidebarStorage(owner, account),
    JSON.stringify([session.account?.id, workspaceId, id])
  );
  let revision = 0;
  let grant: AbortSignal | undefined;
  let pending = new AbortController();
  const validate = () => {
    if (
      end.signal.aborted ||
      host.entries.get(owner) !== entry ||
      !isEnabled(entry.status)
    )
      throw closed();
    session.validate();
    if (grant?.aborted) throw denied();
  };

  function view(): SidebarTreeView {
    const current = model;
    const running = new Set<SidebarItem>();
    const visible = (item: SidebarItem) => {
      if (model !== current || model.byId.get(item.id) !== item) return false;
      for (let node = item.parent; node; node = node.parent) {
        if (!branches.open(node)) return false;
      }
      return true;
    };
    const canUseNote = (item: SidebarItem, docId: string) => {
      if (!item.dropNote || !visible(item)) return false;
      try {
        validate();
        return noteAvailable(context, docId);
      } catch {
        return false;
      }
    };
    return {
      owner,
      id,
      label,
      items: current.roots,
      visible,
      open: branches.open,
      toggle(item) {
        if (!visible(item) || !item.children.length || end.signal.aborted)
          return;
        validate();
        revision++;
        branches.toggle(item);
        registry.refresh();
      },
      canUseNote,
      currentNote(item) {
        const docId = host.binding.activeDocId;
        return docId && canUseNote(item, docId) ? docId : undefined;
      },
      async send(item, intent) {
        const started = revision;
        const command =
          intent.kind === 'open'
            ? item.command
            : intent.kind === 'drop'
              ? item.drop
              : intent.kind === 'note'
                ? item.dropNote
                : item.actions.find(action => action.command === intent.command)
                    ?.command;
        if (!command) throw stale();
        const check = () => {
          validate();
          authorize();
          if (
            started !== revision ||
            !visible(item) ||
            !current.commands.get(command)?.valid()
          )
            throw stale();
          if (
            intent.kind === 'drop' &&
            (!visible(intent.source) || !canDropItem(intent.source, item))
          )
            throw stale();
        };
        check();
        if (running.has(item))
          throw new PluginError('busy', 'A sidebar action is running');
        running.add(item);
        try {
          const address = { workspaceId, treeId: id, itemId: item.id };
          const signal = pending.signal;
          if (intent.kind === 'note') {
            await sendNote(
              context,
              { ...address, kind: 'note', docId: intent.docId },
              command,
              intent.current,
              signal,
              check
            );
            return;
          }
          await abortable(signal, host.activate(owner));
          check();
          const target =
            intent.kind === 'drop'
              ? { ...address, kind: 'drop', sourceId: intent.source.id }
              : { ...address, kind: intent.kind };
          await host.runHandler(entry, command, [target]);
        } finally {
          running.delete(item);
        }
      },
    };
  }

  const stopCommand = host.commandRemoved.subscribe(command => {
    if (model.commands.has(command)) end.abort();
  });
  const stopAccount = host.updates.subscribe(() => {
    if (host.dataAccount !== account || host.isShared) end.abort();
  });
  const stopAccess = host.binding.accessChanged.subscribe(registry.refresh);
  const dispose = () => sub.dispose();
  const sub = lifetime.add(() => {
    stopCommand();
    stopAccount();
    stopAccess();
    grant?.removeEventListener('abort', dispose);
    session.signal.removeEventListener('abort', dispose);
    session.dispose();
    end.abort();
    pending.abort();
    if (trees.delete(key)) {
      registry.refresh();
      if (!trees.size) host.update();
    }
  }, 'sidebar-tree');
  session.signal.addEventListener('abort', dispose, { once: true });
  const replace = (next: typeof model) => {
    validate();
    authorize();
    const required = next.notes
      ? host.grants.signal(entry, 'notes.read')
      : undefined;
    if (required?.aborted) throw denied();
    if ([...next.commands.values()].some(command => !command.valid()))
      throw stale();
    grant?.removeEventListener('abort', dispose);
    grant = required;
    grant?.addEventListener('abort', dispose, { once: true });
    const old = pending;
    pending = new AbortController();
    model = next;
    revision++;
    trees.set(key, view());
    old.abort(stale());
    registry.refresh();
  };
  try {
    replace(model);
    if (trees.size === 1) host.update();
  } catch (error) {
    sub.dispose();
    throw error;
  }
  return {
    update(input: unknown) {
      validate();
      replace(treeItems(context, input));
    },
    dispose: sub.dispose,
  };
}
