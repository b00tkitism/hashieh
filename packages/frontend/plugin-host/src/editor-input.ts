import type { EditorHost } from '@blocksuite/affine/std';

import { drawTextAgain, isComposingIn, onceTyped } from './caret';
import { type CompletionOptions, Completions, type Item } from './completion';
import { EditingContexts } from './editing-contexts';
import { EditorSuggestions } from './editor-suggestions';
import { PluginError } from './errors';
import { type InputMode, ModeView } from './input-mode';
import { type InputRule, InputRules } from './input-rules';
import {
  accepts,
  checkFunction,
  checkOptions,
  Ordered,
  type Owner,
  type Page,
  type Registered,
} from './input-shared';
import { copy } from './json';
import { isApple, isComposing } from './keybindings';
import { assertSynchronous, type Lifetime, type Signal } from './lifetime';
import type { Target } from './targets';
import {
  type TransferHandler,
  type TransferOptions,
  Transfers,
} from './transfer';
import type { WorkspaceBinding } from './workspace';

type EditorKeyEvent = Pick<
  KeyboardEvent,
  'key' | 'code' | 'repeat' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'
> & { readonly selections: Target[] };
type KeyOptions = { flavours?: string[]; priority?: number };
type KeyHandler = (event: EditorKeyEvent) => boolean | void;

// What a key or an on-screen keyboard does to text. Pasting, dropping, Undo and
// formatting are commands of their own.
const changesText = /^(?:insert|delete)(?!FromPaste|FromDrop|ByCut|ByDrag)/;
const typesText = new Set(['insertText', 'insertReplacementText']);

/** Whether a key would type, delete or split text. */
function isTyping(event: KeyboardEvent) {
  const { key, ctrlKey, metaKey, altKey } = event;
  if (event.getModifierState('AltGraph')) {
    return key.length === 1;
  }
  return (
    !ctrlKey &&
    !metaKey &&
    // Option types characters on Apple devices. Elsewhere, Alt is a shortcut.
    (!altKey || isApple()) &&
    (key.length === 1 || ['Enter', 'Backspace', 'Delete', 'Tab'].includes(key))
  );
}

/** On-screen keyboards send this for Enter, and no key. */
const isEnter = (event: Event) =>
  event instanceof InputEvent &&
  ['insertParagraph', 'insertLineBreak'].includes(event.inputType);

/** Keys, typed text, completions, pastes and drops in notes, for plugins. */
export class EditorInput {
  private page?: Page;
  readonly suggestions = new EditorSuggestions();
  readonly fields = new EditingContexts(() => this.current());

  current() {
    return this.page?.current();
  }
  private readonly keys = new Ordered<Registered<{ run: KeyHandler }>>();
  private modes: InputMode[] = [];
  private readonly view = new ModeView();
  private readonly rules: InputRules;
  private readonly completions: Completions;
  private readonly transfers: Transfers;
  private users = 0;
  private stopWaiting?: () => void;
  /** An input method composes text that the mode does not let in. */
  private refusing?: EditorHost;

  constructor(
    binding: WorkspaceBinding,
    private readonly selectionChanged: Signal<void>
  ) {
    const page = () => this.page;
    this.rules = new InputRules(page);
    this.completions = new Completions(page, binding);
    this.transfers = new Transfers(page, binding);
  }

  connect(page: Page) {
    this.page = page;
    this.selectionChanged.subscribe(() => this.completions.moved());
  }

  private get mode() {
    return this.modes.at(-1);
  }

  /** Listen to the page for as long as a plugin has registered something. */
  private use(lifetime: Lifetime, remove: () => void, kind: string) {
    if (!this.users++) {
      this.listen('addEventListener');
    }
    return lifetime.add(() => {
      remove();
      if (!--this.users) {
        this.stopWaiting?.();
        this.listen('removeEventListener');
      }
    }, kind);
  }

  private listen(change: 'addEventListener' | 'removeEventListener') {
    // Between the menus of the editor, which use the keys that they need, and
    // the editor and the app, which listen on the document.
    document.documentElement[change]('keydown', this.onKeyDown);
    const events: [string, (event: never) => void][] = [
      // Before the others, so that these find what the keys have done.
      ['beforeinput', this.settle],
      ['compositionstart', this.settle],
      ['pointerdown', this.settle],
      ['beforeinput', this.onBeforeInput],
      ['compositionstart', this.onComposition],
      ['compositionupdate', this.onComposition],
      ['compositionend', this.onComposition],
      ['input', this.onInput],
      ...this.transfers.events,
    ];
    for (const [name, listener] of events) {
      window[change](name, listener as EventListener, true);
    }
  }

  private readonly onKeyDown = (event: Event) => {
    const { page } = this;
    if (
      !page ||
      !(event instanceof KeyboardEvent) ||
      event.defaultPrevented ||
      isComposing(event) ||
      ['Unidentified', 'Process', 'Dead'].includes(event.key)
    ) {
      return;
    }
    const note = page.noteOf(event);
    if (!note || isComposingIn(note)) {
      return;
    }
    let targets: Target[] | undefined;
    const read = () => (targets ??= page.selected(note));
    const { key, code, repeat, ctrlKey, metaKey, altKey, shiftKey } = event;
    const used = this.keys.all.some(({ flavours, run }) => {
      if (flavours && !(read().length && accepts({ flavours }, read()))) {
        return false;
      }
      try {
        const answer = run(
          Object.freeze({
            key,
            code,
            repeat,
            ctrlKey,
            metaKey,
            altKey,
            shiftKey,
            get selections() {
              return copy(read());
            },
          })
        );
        assertSynchronous(answer, 'editor.onKeyDown');
        return answer === true;
      } catch (error) {
        // `timed` has reported what the plugin threw.
        if (error instanceof PluginError) {
          console.error(error);
        }
        return false;
      }
    });
    if (used || (this.mode?.blockTextInput && isTyping(event))) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  private readonly onBeforeInput = (event: InputEvent) => {
    const note = this.page?.noteOf(event);
    if (!note) {
      return;
    }
    const { inputType } = event;
    const blocked = !!this.mode?.blockTextInput && changesText.test(inputType);
    const accepted =
      !blocked && isEnter(event) && this.completions.press('Enter', event);
    if (blocked || accepted || this.refusing) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (!event.isComposing) {
      this.wait(note, event, typesText.has(inputType));
    }
  };

  private readonly onComposition = (event: CompositionEvent) => {
    const note = this.page?.noteOf(event);
    if (event.type === 'compositionstart') {
      this.refusing = this.mode?.blockTextInput ? note : undefined;
    }
    const { refusing } = this;
    if (refusing) {
      // Browsers do not let a page refuse this text. The editor must not take
      // it from the page, and then draws its own text again.
      event.stopImmediatePropagation();
      if (event.type === 'compositionend') {
        this.refusing = undefined;
        drawTextAgain(refusing);
      }
    } else if (note && event.type === 'compositionend') {
      this.wait(note, event, true);
    }
  };

  /** The text of a composition is on the screen now, though not in the note. */
  private readonly onInput = (event: InputEvent) => {
    const note = event.isComposing ? this.page?.noteOf(event) : undefined;
    if (note && !this.refusing) {
      this.completions.typed(note);
    }
  };

  /** The keys that wait for a list come before anything else. */
  private readonly settle = (event: Event) => {
    if (!isEnter(event)) {
      this.completions.settle();
    }
  };

  private wait(
    note: EditorHost,
    event: InputEvent | CompositionEvent,
    typed: boolean
  ) {
    this.stopWaiting?.();
    this.stopWaiting = undefined;
    if (!this.rules.any && !this.completions.any) {
      return;
    }
    this.completions.expect();
    this.stopWaiting = onceTyped(note, event, () => {
      if (typed) {
        this.rules.typed(note);
      }
      this.completions.typed(note);
    });
  }

  context(owner: Owner, check: () => void) {
    const { lifetime } = owner;
    const checkWrite = () => {
      check();
      owner.checkWrite();
    };
    return {
      onKeyDown: (run: KeyHandler, options?: KeyOptions) => {
        check();
        checkFunction(run, 'the handler');
        const remove = this.keys.add({
          ...checkOptions(options),
          owner,
          run: lifetime.timed('event:editor.key', run),
        });
        return this.use(lifetime, remove, 'event:editor.key');
      },
      setInputMode: (options: InputMode) => {
        check();
        const mode = this.view.check(options);
        this.modes = [...this.modes, mode];
        const show = () => this.view.show(this.mode, () => this.page);
        show();
        return this.use(
          lifetime,
          () => {
            this.modes = this.modes.filter(item => item !== mode);
            show();
          },
          'editor-mode'
        );
      },
      registerInputRule: (rule: InputRule) => {
        checkWrite();
        const remove = this.rules.add(rule, owner);
        return this.use(lifetime, remove, 'editor-rule');
      },
      registerCompletion: <T extends Item>(options: CompletionOptions<T>) => {
        checkWrite();
        const remove = this.completions.add(
          options as unknown as CompletionOptions<Item>,
          owner
        );
        return this.use(lifetime, remove, 'editor-completion');
      },
      onTransfer: (options: TransferOptions, fn: TransferHandler) => {
        checkWrite();
        const remove = this.transfers.add(options, fn, owner);
        return this.use(lifetime, remove, 'editor-transfer');
      },
    };
  }
}
