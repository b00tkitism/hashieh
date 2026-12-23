import { PluginError } from './errors';
import { copy } from './json';
import { type Lifetime, Signal } from './lifetime';
import type { Manifest } from './manifest';
import { isTargetValid, type Target } from './targets';
import type { WorkspaceBinding } from './workspace';

type Command = Manifest['contributes']['commands'][number];

export type Surface = NonNullable<Command['editor']>['surfaces'][number];

/** Where a command was started. The last two work without a menu. */
export type Source = Surface | 'palette' | 'shortcut';

type Present = (at: Target, source: Source) => false | string | undefined;
type Marker = {
  workspace: string;
  /** Block IDs by document. */
  docs: Map<string, Set<string>>;
  command: Command;
};

function selects(targets: Target[], selection: string | undefined) {
  switch (selection) {
    case 'text':
      return targets.some(at => at.length > 0);
    case 'caret':
      return (
        targets.length === 1 && targets[0].offset >= 0 && !targets[0].length
      );
    case 'block':
      return targets.length > 0 && targets.every(at => at.offset === -1);
    default:
      return true;
  }
}

// Manifest actions are usable before activation. A presenter can refine a
// label or hide the action after activation, but cannot lift a write guard.
export class Actions {
  readonly markers = new Set<Marker>();
  readonly redraw = new Signal<void>();
  readonly selectionChanged = new Signal<void>();
  private readonly commands = new Map<string, Command>();
  private readonly presenters = new Map<string, Present>();
  read = (): Target[] => [];
  /** The active note accepts changes, wherever the caret is. */
  canWrite = () => false;
  anchor?: (id: string) => HTMLElement | undefined;
  select?: (
    at: Pick<Target, 'doc' | 'workspace' | 'id' | 'offset' | 'length'>
  ) => void;

  register(command: Command, lifetime: Lifetime) {
    this.commands.set(command.id, command);
    lifetime.add(() => this.commands.delete(command.id), 'host:command');
  }

  list() {
    return copy([...this.commands.values()]);
  }

  has(id: string) {
    return this.commands.has(id);
  }

  /**
   * Whether a command may run on these targets, for every way to start one.
   * Without a target only commands that do not ask for one can.
   */
  resolve(id: string, targets: Target[], source: Source | 'marker') {
    const command = this.commands.get(id);
    if (!command) {
      return;
    }
    const { editor } = command;
    // The plugin has chosen the block that it marked.
    if (source === 'marker') {
      const allowed = !editor?.write || targets.every(at => at.writable);
      return allowed ? { at: targets[0], item: undefined } : undefined;
    }
    const inMenu = source !== 'palette' && source !== 'shortcut';
    if (inMenu && !editor?.surfaces.includes(source)) {
      return;
    }
    const at = targets.length === 1 ? targets[0] : undefined;
    let label: string | false | undefined;
    if (editor) {
      const { write, flavours, selection } = editor;
      if (
        (write &&
          !(targets.length
            ? targets.every(at => at.writable)
            : this.canWrite())) ||
        (flavours &&
          !(
            targets.length && targets.every(at => flavours.includes(at.flavour))
          )) ||
        !selects(targets, selection)
      ) {
        return;
      }
      try {
        label = at && this.presenters.get(id)?.(copy(at), source);
        if (
          label !== undefined &&
          label !== false &&
          typeof label !== 'string'
        ) {
          throw new PluginError(
            'invalid',
            'Expected a synchronous command label'
          );
        }
      } catch (error) {
        console.error(`Plugin command ${id}`, error);
        return;
      }
      if (label === false) {
        return;
      }
    }
    return {
      at,
      item: {
        id,
        title: label || editor?.title || command.title,
        icon: command.icon,
        aliases: editor?.aliases ?? [],
      },
    };
  }

  forTarget(at: Target, surface: Surface) {
    return [...this.commands.keys()].flatMap(
      id => this.resolve(id, [at], surface)?.item ?? []
    );
  }

  context(
    manifest: Manifest,
    binding: WorkspaceBinding,
    lifetime: Lifetime,
    check: () => void
  ) {
    const own = (id: string) => {
      check();
      const command = this.commands.get(id);
      if (!command || !manifest.contributes.commands.includes(command)) {
        throw new PluginError('invalid', `Undeclared command ${id}`);
      }
      return command;
    };
    const current = () => {
      check();
      const targets = this.read();
      return targets.length === 1 ? copy(targets[0]) : undefined;
    };
    return {
      selection: {
        get: current,
        getAll: () => {
          check();
          return copy(this.read());
        },
        set: (at: Parameters<NonNullable<Actions['select']>>[0]) => {
          check();
          if (!this.select) {
            throw new PluginError('unavailable', 'No active editor');
          }
          this.select(at);
        },
        onDidChange: (fn: (at?: Target) => void) => {
          check();
          const notify = lifetime.timed('event:selection', fn);
          return lifetime.add(
            this.selectionChanged.subscribe(() => notify(current())),
            'event:selection'
          );
        },
        onDidChangeAll: (fn: (targets: Target[]) => void) => {
          check();
          const notify = lifetime.timed('event:selection.all', fn);
          return lifetime.add(
            this.selectionChanged.subscribe(() => notify(copy(this.read()))),
            'event:selection.all'
          );
        },
        isValid: (targets: Target[]) => {
          check();
          return targets.every(at => isTargetValid(binding, at));
        },
        isCurrent: (expected: Target[]) => {
          check();
          const targets = this.read();
          return (
            targets.length === expected.length &&
            targets.every((at, i) => {
              const old = expected[i];
              return (
                old &&
                at.workspace === old.workspace &&
                at.doc === old.doc &&
                at.id === old.id &&
                at.offset === old.offset &&
                at.length === old.length &&
                at.selected === old.selected &&
                at.revision === old.revision &&
                at.flavour === old.flavour &&
                at.writable === old.writable
              );
            })
          );
        },
      },
      commands: {
        available: (surface: Surface) => {
          const at = current();
          return at ? copy(this.forTarget(at, surface)) : [];
        },
        has: (id: string) => {
          check();
          return this.has(id);
        },
        list: () => {
          check();
          return this.list();
        },
        present: (id: string, fn: Present) => {
          if (!own(id).editor || this.presenters.has(id)) {
            throw new PluginError(
              'invalid',
              `Missing or duplicate editor action ${id}`
            );
          }
          this.presenters.set(id, fn);
          return lifetime.add(() => this.presenters.delete(id), 'presenter');
        },
      },
      registerBlockMarkers: (commandId: string) => {
        const command = own(commandId);
        const entry: Marker = {
          workspace: '',
          docs: new Map(),
          command,
        };
        this.markers.add(entry);
        const token = lifetime.add(() => {
          this.markers.delete(entry);
          this.redraw.emit();
        }, 'block-markers');
        return {
          dispose: token.dispose,
          set: (doc: string, ids: string[]) => {
            check();
            if (!this.markers.has(entry)) {
              throw new PluginError('closed', 'Marker disposed');
            }
            const workspace = binding.require().id;
            if (entry.workspace !== workspace) {
              entry.workspace = workspace;
              entry.docs.clear();
            }
            if (ids.length) {
              entry.docs.set(doc, new Set(ids));
            } else {
              entry.docs.delete(doc);
            }
            this.redraw.emit();
          },
        };
      },
    };
  }
}
