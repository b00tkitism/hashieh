import { CanvasActionMenus } from './canvas-action-menus';
import { PluginError } from './errors';
import { copy } from './json';
import { type Lifetime, Signal } from './lifetime';
import type { Manifest } from './manifest';
import { BlockExtras } from './native-block-extras';
import type { Place } from './selection';
import { isSameSelection, isTargetValid, type Target } from './targets';
import type { WorkspaceBinding } from './workspace';

type Command = Manifest['contributes']['commands'][number];

export type Surface = NonNullable<Command['editor']>['surfaces'][number];

/** Where a command was started, including buttons attached to native blocks. */
export type Source = Surface | 'palette' | 'shortcut' | 'block';

export type Choice = {
  id: string;
  title: string;
  icon?: string;
  active?: boolean;
  disabled?: boolean;
};
type Presented = {
  title?: string;
  active?: boolean;
  disabled?: boolean;
  items?: Choice[];
};
/** An entry of a menu. Without `active`, it is no toggle. */
export type ActionItem = Presented & {
  id: string;
  title: string;
  icon?: string;
  aliases: string[];
  group?: string;
  description?: string;
};
type Answer = string | false | undefined | Presented;
type Presenter = (at: Target & Target[], source: Source) => Answer;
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
      // The user is in a cell then, and did not select the table around it.
      return (
        targets.length > 0 &&
        targets.every(at => at.offset === -1 && at.kind !== 'cell')
      );
    default:
      return true;
  }
}

const isText = (value: unknown) => typeof value === 'string' && value !== '';
const isFlag = (value: unknown) =>
  value === undefined || typeof value === 'boolean';
const isLook = ({ active, disabled }: Presented) =>
  isFlag(active) && isFlag(disabled);

/** What a presenter returned, or `false` to hide the command. */
function readAnswer(answer: Answer): Presented | false {
  if (answer === false || answer === undefined) {
    return answer ?? {};
  }
  if (typeof answer === 'string') {
    return { title: answer };
  }
  const { title, items } = answer ?? {};
  if (
    typeof answer !== 'object' ||
    'then' in answer ||
    !(title === undefined || typeof title === 'string') ||
    !isLook(answer) ||
    !(
      items === undefined ||
      (Array.isArray(items) &&
        new Set(items.map(item => item?.id)).size === items.length &&
        items.every(
          item => isText(item?.id) && isText(item.title) && isLook(item)
        ))
    )
  ) {
    throw new PluginError(
      'invalid',
      'Expected a command label or { title, active, disabled, items } at once'
    );
  }
  return copy({
    title,
    active: answer.active,
    disabled: answer.disabled,
    items: items?.map(({ id, title, icon, active, disabled }) => ({
      id,
      title,
      icon,
      active,
      disabled,
    })),
  });
}

// Manifest actions are usable before activation. A presenter can refine a
// label or hide the action after activation, but cannot lift a write guard.
export class Actions {
  readonly markers = new Set<Marker>();
  readonly redraw = new Signal<void>();
  readonly extras = new BlockExtras(() => this.redraw.emit());
  readonly selectionChanged = new Signal<void>();
  /** Presenters may answer differently now, while a menu is open. */
  readonly presented = new Signal<void>();
  readonly board = new CanvasActionMenus(() => this.presented.emit());
  private readonly commands = new Map<string, Command>();
  private readonly presenters = new Map<string, Presenter>();
  read = (): Target[] => [];
  /** The active note accepts changes, wherever the caret is. */
  canWrite = () => false;
  /** Shapes are selected with this block, which have no target. */
  hasMore = (_targets: Target[]) => false;
  anchor?: (id: string) => HTMLElement | undefined;
  select?: (places: Place[]) => void;
  /** Rectangles of these places, or of the current selection. */
  rects?: (places?: Place[]) => DOMRect[];

  register(command: Command) {
    this.commands.set(command.id, command);
    return () => {
      this.commands.delete(command.id);
      this.presenters.delete(command.id);
      if (this.extras.groups.size) this.redraw.emit();
    };
  }

  get(id: string) {
    return this.commands.get(id);
  }

  list() {
    return copy([...this.commands.values()]);
  }

  has(id: string) {
    return this.commands.has(id);
  }

  /**
   * Whether a command may run on these targets, for every way to start one.
   * Without a target only commands that do not ask for one can. `several` says
   * that more is selected than the targets, such as shapes on a canvas.
   */
  resolve(
    id: string,
    targets: Target[],
    source: Source | 'marker',
    several = targets.length > 1
  ):
    | { at?: Target; args: unknown[]; item?: ActionItem; label?: string }
    | undefined {
    const command = this.commands.get(id);
    if (!command) {
      return;
    }
    const { editor } = command;
    const at = targets.length === 1 ? targets[0] : undefined;
    const args = editor?.multiple ? [targets] : at ? [at] : [];
    // The plugin has chosen the block that it marked.
    if (source === 'marker') {
      const allowed = !editor?.write || targets.every(at => at.writable);
      return allowed ? { at, args } : undefined;
    }
    const inMenu =
      source !== 'palette' && source !== 'shortcut' && source !== 'block';
    if (
      inMenu &&
      (!editor?.surfaces.includes(source) ||
        !targets.length ||
        (several && !editor.multiple) ||
        // A cell is part of its table. Authors have to expect one.
        (!editor.flavours && targets.some(at => at.kind === 'cell')))
    ) {
      return;
    }
    let presented: Presented | false = {};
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
      const presenter = args.length ? this.presenters.get(id) : undefined;
      try {
        presented = readAnswer(
          presenter?.(copy(args[0]) as Target & Target[], source)
        );
      } catch (error) {
        console.error(`Plugin command ${id}`, error);
        return;
      }
      if (!presented || (presented.disabled && !inMenu)) {
        return;
      }
    }
    return {
      at,
      args,
      label: presented.title,
      item: {
        ...presented,
        id,
        title: presented.title || editor?.title || command.title,
        icon: command.icon,
        aliases: editor?.aliases ?? [],
        group: editor?.group,
        description: editor?.description,
      },
    };
  }

  /** The commands of a menu for all of these targets, as it lists them. */
  forTargets(
    targets: Target[],
    surface: Surface,
    several = targets.length > 1 || this.hasMore(targets)
  ) {
    const found = [...this.commands.values()].flatMap(command => {
      const item = this.resolve(command.id, targets, surface, several)?.item;
      return item ? [{ item, order: command.editor?.order ?? 0 }] : [];
    });
    const groups = [undefined, ...found.map(({ item }) => item.group)];
    return found
      .sort(
        (a, b) =>
          groups.indexOf(a.item.group) - groups.indexOf(b.item.group) ||
          a.order - b.order
      )
      .map(({ item }) => item);
  }

  /** The handler gets all targets, as one list. */
  isMultiple(id: string) {
    return !!this.commands.get(id)?.editor?.multiple;
  }

  context(
    owns: (id: string) => boolean,
    binding: WorkspaceBinding,
    lifetime: Lifetime,
    check: () => void,
    native: () => { id: string; title: string }[]
  ) {
    const own = (id: string) => {
      check();
      const command = this.commands.get(id);
      if (!command || !owns(id)) {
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
        set: (at: Place | Place[]) => {
          check();
          if (!this.select) {
            throw new PluginError('unavailable', 'No active editor');
          }
          this.select([at].flat());
        },
        rects: (at?: Place | Place[]) => {
          check();
          return this.rects?.(at && [at].flat()) ?? [];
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
            isSameSelection(targets, expected) &&
            targets.every((at, i) => at.writable === expected[i].writable)
          );
        },
      },
      commands: {
        available: (surface: Surface, targets?: Target[]) => {
          check();
          const at = targets ?? this.read();
          return at.every(item => isTargetValid(binding, item))
            ? copy(this.forTargets(copy(at), surface))
            : [];
        },
        has: (id: string, { includeApp }: { includeApp?: boolean } = {}) => {
          check();
          return (
            this.has(id) || (!!includeApp && native().some(at => at.id === id))
          );
        },
        list: ({ includeApp }: { includeApp?: boolean } = {}): (Command & {
          app?: true;
        })[] => {
          check();
          return includeApp
            ? [
                ...this.list(),
                ...native().map(at => ({ ...at, app: true as const })),
              ]
            : this.list();
        },
        present: (id: string, fn: Presenter) => {
          if (!own(id).editor || this.presenters.has(id)) {
            throw new PluginError(
              'invalid',
              `Missing or duplicate editor action ${id}`
            );
          }
          this.presenters.set(id, fn);
          const refresh = () => this.presented.emit();
          const { dispose } = lifetime.add(() => {
            // An added command can be replaced by one with the same ID.
            if (this.presenters.get(id) === fn) {
              this.presenters.delete(id);
            }
            refresh();
          }, 'presenter');
          refresh();
          return { dispose, refresh };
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
