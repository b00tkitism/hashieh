import { isApple, split, systemKeybinding } from './keybindings';
import { Signal } from './lifetime';
import type { Manifest } from './manifest';
import type { Options } from './plugin';

type Command = Pick<
  Manifest['contributes']['commands'][number],
  'id' | 'title' | 'keybinding' | 'keybindingScope' | 'editor'
>;
/** `note` still runs outside notes. The others never run. */
export type Conflict = { with: 'app' | 'plugin' | 'note'; title?: string };

const storageKey = 'keybindings';
const modifiers = new Set([
  '$mod',
  'Shift',
  'Alt',
  'Control',
  'Meta',
  'AltGraph',
]);

// Shortcuts of BlockSuite's text blocks, which are in no list of the app.
const noteShortcuts = `
  $mod+A $mod+B $mod+C $mod+E $mod+I $mod+K $mod+U $mod+V $mod+X $mod+Y $mod+Z
  $mod+Shift+Z $mod+Shift+V $mod+Shift+S $mod+Shift+L $mod+Shift+E $mod+Shift+R
  $mod+Shift+D $mod+Alt+D $mod+Alt+C $mod+Enter $mod+Backspace
  $mod+Shift+ArrowUp $mod+Shift+ArrowDown $mod+Alt+ArrowUp $mod+Alt+ArrowDown
  ${[0, 1, 2, 3, 4, 5, 6, 8, 9].map(n => `$mod+Alt+${n} $mod+Shift+${n}`).join(' ')}
  Enter Shift+Enter Tab Shift+Tab Backspace Delete Escape Space
  ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown
  Shift+ArrowUp Shift+ArrowDown Shift+ArrowLeft Shift+ArrowRight
`
  .trim()
  .split(/\s+/);

const characters: Record<string, string> = {
  Backquote: '`',
  Backslash: '\\',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Equal: '=',
  Minus: '-',
  Period: '.',
  Quote: "'",
  Semicolon: ';',
  Slash: '/',
};

/** One text for all ways to write the same presses, or none if it is wrong. */
function presses(keybinding: string) {
  const mod = isApple() ? 'Meta' : 'Control';
  const found = split(keybinding).map(({ held, key }) => {
    const name = key.replace(/^(?:Key|Digit)(?=.$)/, '');
    return held.every(item => modifiers.has(item)) && name
      ? [
          ...new Set(held.map(item => (item === '$mod' ? mod : item))),
          (characters[name] ?? name).toUpperCase(),
        ]
          .toSorted()
          .join('+')
      : undefined;
  });
  return found.includes(undefined) ? undefined : found.join(' ');
}

/** Whether one shortcut is the other, or its first presses. */
function overlap(a: string, b: string) {
  return `${a} `.startsWith(`${b} `) || `${b} `.startsWith(`${a} `);
}

export const isShortcut = (keybinding: string) =>
  presses(keybinding) !== undefined;

/** An editor command only listens while the user works in a note. */
export function scopeOf({ keybindingScope, editor }: Command) {
  const limited = editor?.write || editor?.flavours || editor?.selection;
  return keybindingScope ?? (limited ? 'editor' : 'app');
}

/**
 * Which keys run which plugin command on this device: those of the manifest,
 * unless the user chose others. One press runs one command. AFFiNE's own come
 * first, then what the user chose, then the plugin that was there first.
 */
export type SystemBinding = {
  keybinding: string;
  dispose: () => void;
  reassign: (
    keybinding: string
  ) => Promise<'registered' | 'conflict' | 'cancelled'>;
};

export class Shortcuts {
  readonly system = new Map<string, SystemBinding>();

  /** A system-wide shortcut intercepts even keys reserved for a note. */
  reserved(keybinding: string) {
    const own = presses(keybinding);
    if (!own) return true;
    const matches = (other?: string) => {
      const their = other && presses(other);
      return !!their && overlap(own, their);
    };
    return (
      this.app().some(({ binding }) => matches(binding)) ||
      noteShortcuts.some(matches) ||
      [...this.commands.values()].some(command => matches(this.of(command)))
    );
  }

  readonly changed = new Signal<void>();
  /** AFFiNE's commands, which come and go with its views. */
  app = (): { title: string; binding: string }[] => [];
  private readonly commands = new Map<string, Command>();

  constructor(private readonly storage: Options['storage']) {
    storage.watch?.(key => {
      if (key === storageKey) {
        this.changed.emit();
      }
    });
  }

  private chosen(): Record<string, string | null> {
    try {
      const saved: unknown = JSON.parse(
        this.storage.getItem(storageKey) ?? '{}'
      );
      return saved && typeof saved === 'object'
        ? (saved as Record<string, string | null>)
        : {};
    } catch {
      return {};
    }
  }

  register(command: Command) {
    this.commands.set(command.id, command);
    if (this.system.size) this.changed.emit();
    return () => {
      this.commands.delete(command.id);
    };
  }

  has(id: string) {
    return this.commands.has(id);
  }

  isChosen(id: string) {
    return Object.hasOwn(this.chosen(), id);
  }

  /** What the command listens to, or nothing if it has no shortcut. */
  of({ id, keybinding }: Command): string | undefined {
    const chosen = this.chosen();
    const value = Object.hasOwn(chosen, id) ? chosen[id] : keybinding;
    return typeof value === 'string' && value
      ? systemKeybinding(value)
      : undefined;
  }

  /** Save the user's choice: keys, `null` for none, `undefined` to undo it. */
  choose(id: string, keybinding: string | null | undefined) {
    const { [id]: _, ...others } = this.chosen();
    const chosen =
      keybinding === undefined ? others : { ...others, [id]: keybinding };
    if (Object.keys(chosen).length) {
      this.storage.setItem(storageKey, JSON.stringify(chosen));
    } else {
      this.storage.removeItem(storageKey);
    }
    this.changed.emit();
  }

  /** What else answers to the keys of a command, if that keeps it from it. */
  conflict(command: Command): Conflict | undefined {
    const binding = this.of(command);
    const own = binding && presses(binding);
    if (!own) {
      return;
    }
    const isSame = (other: string) => {
      const theirs = presses(other);
      return theirs !== undefined && overlap(own, theirs);
    };
    const app = this.app().find(({ binding }) => isSame(binding));
    if (app) {
      return { with: 'app', title: app.title };
    }
    const inNote = noteShortcuts.some(isSame);
    if (inNote && scopeOf(command) === 'editor') {
      return { with: 'app' };
    }
    const ids = [...this.commands.keys()];
    const position = ({ id }: Command) => {
      const index = ids.indexOf(id);
      return this.isChosen(id) ? index - ids.length : index;
    };
    const other = [...this.commands.values()].find(other => {
      const theirs = other.id !== command.id && this.of(other);
      return theirs && isSame(theirs) && position(other) < position(command);
    });
    return other
      ? { with: 'plugin', title: other.editor?.title ?? other.title }
      : inNote
        ? { with: 'note' }
        : undefined;
  }

  /** Whether the keys that were pressed belong to this command. */
  runs(command: Command) {
    const conflict = this.conflict(command);
    return !conflict || conflict.with === 'note';
  }
}
