import { I18n } from '@affine/i18n';
import type { EditorHost } from '@blocksuite/affine/std';
import { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';

import { isComposingIn, keepText, KeptSelection } from './caret';
import { errorText, PluginError } from './errors';
import {
  accepts,
  checkFunction,
  checkOptions,
  type DocHandle,
  Ordered,
  type Owner,
  type Page,
  type Registered,
} from './input-shared';
import { copy } from './json';
import { assertSynchronous, bounded } from './lifetime';
import { isTargetValid, type Target } from './targets';
import { notify } from './toasts';
import type { WorkspaceBinding } from './workspace';

export type TransferOptions = {
  types: string[];
  flavours?: string[];
  priority?: number;
  multiple?: boolean;
};
type TransferData = {
  kind: 'paste' | 'drop';
  types: string[];
  text?: string;
  html?: string;
  files: File[];
  internal: boolean;
  getData(type: string): string;
  signal: AbortSignal;
};
type Edit = (doc: DocHandle) => void;
type Answer = Edit | undefined | void;
export type TransferHandler = (
  data: TransferData,
  at: Target & Target[]
) => Answer | Promise<Answer>;
type Handler = Registered<
  Pick<TransferOptions, 'types' | 'multiple'> & { run: TransferHandler }
>;
type Transfer = {
  note: EditorHost;
  targets: Target[];
  data: Omit<TransferData, 'signal'>;
  /** Do what the app would have done. False if the user has moved on. */
  pass(): Promise<boolean>;
};
type Content = { strings: Map<string, string>; files: File[] };

const isMatch = (pattern: string, type: string) =>
  pattern.endsWith('/*')
    ? type.startsWith(pattern.slice(0, -1))
    : pattern === type;

/** Browsers empty the original once its event is over. */
function readAll(source: DataTransfer): Content {
  const strings = new Map<string, string>();
  for (const type of source.types) {
    if (type !== 'Files') {
      strings.set(type, source.getData(type));
    }
  }
  return { strings, files: [...source.files] };
}

const nothing: Content = { strings: new Map(), files: [] };

function eventWith(
  { strings, files }: Content,
  kind: 'paste' | 'drop',
  at?: { clientX: number; clientY: number }
) {
  const data = new DataTransfer();
  strings.forEach((value, type) => data.setData(type, value));
  files.forEach(file => data.items.add(file));
  // The editor ignores a drop that allows nothing, which only the browser may
  // change.
  Object.defineProperty(data, 'effectAllowed', { value: 'all' });
  const init = { bubbles: true, cancelable: true, composed: true };
  const isPaste = kind === 'paste';
  const event = isPaste
    ? new ClipboardEvent(kind, init)
    : new DragEvent(kind, { ...init, ...at });
  // Firefox drops data that is passed to the constructor.
  Object.defineProperty(event, isPaste ? 'clipboardData' : 'dataTransfer', {
    value: data,
  });
  return event;
}

/** A canvas pastes to where the pointer was last. */
function keepPointer(note: EditorHost) {
  const gfx = note.std.getOptional(GfxControllerIdentifier);
  // Pages have none.
  const tool = gfx && 'tool' in gfx ? gfx.tool : undefined;
  const before = tool?.lastMousePos$.peek();
  return (send: () => void) => {
    if (!gfx || !tool || !before) {
      send();
      return;
    }
    const pointer = tool.lastMouseViewPos$;
    const now = pointer.peek();
    // The user can have scrolled.
    const [x, y] = gfx.viewport.toViewCoord(before.x, before.y);
    pointer.value = { x, y };
    try {
      send();
    } finally {
      pointer.value = now;
    }
  };
}

/** An editor ignores events in a hidden tab, and while the focus is elsewhere. */
function wake(note: EditorHost) {
  note.dispatchEvent(new FocusEvent('focusin'));
}

const pause = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

/** An input method loses its text when the caret moves or the line changes. */
async function whenComposed(note: EditorHost) {
  for (let wait = isComposingIn(note); wait && note.isConnected;) {
    // The editor takes over the text shortly after the end.
    await pause(50);
    wait = isComposingIn(note);
  }
}

/** Pastes and drops in notes that a plugin turns into something else. */
export class Transfers {
  private readonly handlers = new Ordered<Handler>();
  private readonly passed = new WeakSet<Event>();
  /** Something of the app is being dragged, such as a block. */
  private dragging = false;
  /** Ends when what plugins and the app have to insert is in the notes. */
  private inserted = Promise.resolve();

  constructor(
    private readonly page: () => Page | undefined,
    private readonly binding: WorkspaceBinding
  ) {}

  readonly events: [string, (event: never) => void][] = [
    ['paste', (event: ClipboardEvent) => this.onPaste(event)],
    ['drop', (event: DragEvent) => this.onDrop(event)],
    ['dragstart', () => void (this.dragging = true)],
    ['dragend', () => void (this.dragging = false)],
  ];

  add(options: TransferOptions, fn: TransferHandler, owner: Owner) {
    const { types, multiple = false } = options;
    if (
      !Array.isArray(types) ||
      !types.length ||
      !types.every(type => type === 'Files' || /^[^\s/]+\/[^\s/]+$/.test(type))
    ) {
      throw new PluginError('invalid', 'Expected MIME types or "Files"');
    }
    checkFunction(fn, 'the handler');
    return this.handlers.add({
      ...checkOptions(options),
      owner,
      types: [...types],
      multiple: !!multiple,
      run: owner.lifetime.timed('editor:transfer', fn),
    });
  }

  private onPaste(event: ClipboardEvent) {
    const page = this.page();
    const note = page?.noteOf(event);
    if (page && note && event.clipboardData) {
      this.offer(event, event.clipboardData, note, page.selected(note));
    }
  }

  private onDrop(event: DragEvent) {
    const page = this.page();
    const note = page?.noteUnder(event);
    const { dragging } = this;
    this.dragging = false;
    if (page && note && event.dataTransfer && !dragging) {
      const at = page.under(note, event.clientX, event.clientY);
      this.offer(event, event.dataTransfer, note, at ? [at] : []);
    }
  }

  private offer(
    event: ClipboardEvent | DragEvent,
    source: DataTransfer,
    note: EditorHost,
    targets: Target[]
  ) {
    if (
      event.defaultPrevented ||
      this.passed.has(event) ||
      !targets.length ||
      !targets.every(at => at.writable)
    ) {
      return;
    }
    const types = [...source.types];
    // Files have no names or contents before a drop, but have a type.
    const all = [...types, ...[...source.files].map(file => file.type)];
    const handlers = this.handlers.all.filter(
      handler =>
        (targets.length === 1 || handler.multiple) &&
        accepts(handler, targets) &&
        handler.types.some(pattern => all.some(type => isMatch(pattern, type)))
    );
    if (!handlers.length) {
      return;
    }
    const content = readAll(source);
    const { strings, files } = content;
    const html = strings.get('text/html');
    const transfer: Transfer = {
      note,
      targets,
      data: {
        kind: event instanceof ClipboardEvent ? 'paste' : 'drop',
        types,
        text: strings.get('text/plain'),
        html,
        files,
        internal: !!html?.includes('data-blocksuite-snapshot'),
        getData: type => strings.get(type) ?? '',
      },
      pass:
        event instanceof ClipboardEvent
          ? this.paster(note, content, targets)
          : this.dropper(note, content, event, targets[0]),
    };
    const run = this.ask(transfer, handlers);
    // Handlers that decline at once leave the event to the app, untouched.
    const first = run.next();
    if (!first.done) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event instanceof DragEvent) {
        // The drag is over for the app too, which has drawn where it would
        // insert something and has put its toolbar away.
        this.send(event.target ?? note, eventWith(nothing, 'drop', event));
      }
      this.finish(transfer, run, first.value).catch(console.error);
    }
  }

  /** Give an event to the app. False if it has no use for it. */
  private send(target: EventTarget, event: Event) {
    this.passed.add(event);
    return !target.dispatchEvent(event);
  }

  /** The user can be anywhere when a plugin declines, and stays there. */
  private paster(note: EditorHost, content: Content, targets: Target[]) {
    const place = new KeptSelection(note);
    const withPointer = keepPointer(note);
    return async () => {
      const page = this.page();
      if (!page?.canReturn(note)) {
        return false;
      }
      // The editor learns of the last keys a little later.
      page.selected(note);
      const user = new KeptSelection(note);
      if (!place.select()) {
        return false;
      }
      wake(note);
      const start = note.std.range.value?.startContainer;
      const element = start instanceof Element ? start : start?.parentElement;
      const target = element && note.contains(element) ? element : note;
      const text = content.strings.get('text/plain');
      const send = () =>
        note.std.clipboard.follow(() =>
          withPointer(() => {
            if (!this.send(target, eventWith(content, 'paste')) && text) {
              // What the browser would do with the original.
              document.execCommand('insertText', false, text);
            }
          })
        );
      const sent = user.isElsewhere(place)
        ? user.stay(place, targets, send)
        : send();
      // Pictures can load slowly. They go to the right place all the same.
      await Promise.race([sent, pause(10_000)]);
      return true;
    };
  }

  private dropper(
    note: EditorHost,
    content: Content,
    { clientX, clientY }: DragEvent,
    { id }: Target
  ) {
    const corner = () => note.view.getBlock(id)?.getBoundingClientRect();
    const before = corner();
    return async () => {
      const now = corner();
      if (!before || !now) {
        return false;
      }
      // The note can have been scrolled, or have got more lines above.
      const at = {
        clientX: clientX + now.x - before.x,
        clientY: clientY + now.y - before.y,
      };
      const target = document.elementFromPoint(at.clientX, at.clientY);
      if (
        !target ||
        this.page()?.under(note, at.clientX, at.clientY)?.id !== id
      ) {
        return false;
      }
      wake(note);
      // Browsers insert nothing of their own into a note.
      const send = () =>
        note.std.clipboard.follow(() => {
          this.send(target, eventWith(content, 'drop', at));
        });
      await Promise.race([keepText(note, send), pause(10_000)]);
      return true;
    };
  }

  /** Yields the answers of one handler after the other, unless they decline. */
  private *ask({ data, targets }: Transfer, handlers: Handler[]) {
    for (const { owner, multiple, run } of handlers) {
      const abort = new AbortController();
      const { lifetime } = owner;
      const signal = AbortSignal.any([abort.signal, lifetime.signal]);
      try {
        owner.checkWrite();
        const answer = run(
          { ...data, types: [...data.types], files: [...data.files], signal },
          copy(multiple ? targets : targets[0]) as Target & Target[]
        );
        if (answer !== undefined) {
          yield { owner, answer, abort };
        }
      } catch {
        // `timed` has reported it. The next handler or the app takes over.
      }
    }
  }

  /**
   * One after the other, so that each finds its place as the last left it. The
   * place can still change until `run`, which has to check it.
   */
  private insert(note: EditorHost, run: () => void | Promise<void>) {
    const turn = this.inserted.then(() => whenComposed(note)).then(run);
    this.inserted = turn.catch(() => {});
    return turn;
  }

  private async finish(
    transfer: Transfer,
    run: ReturnType<Transfers['ask']>,
    first: {
      owner: Owner;
      answer: ReturnType<TransferHandler>;
      abort: AbortController;
    }
  ) {
    const { targets, note, pass } = transfer;
    const isValid = () =>
      note.isConnected && targets.every(at => isTargetValid(this.binding, at));
    let next: typeof first | undefined = first;
    while (next) {
      const { owner, answer, abort } = next;
      const { lifetime } = owner;
      try {
        const edit = await bounded(() => answer);
        if (edit !== undefined && typeof edit !== 'function') {
          throw new PluginError('invalid', 'Expected a function or undefined');
        }
        if (edit && !lifetime.disposed) {
          const doc = await owner.open(note.store.id);
          await this.insert(note, () => {
            owner.checkWrite();
            if (!isValid()) {
              notify(I18n['com.affine.plugins.doc-changed']());
              return;
            }
            try {
              doc.transact(() => assertSynchronous(edit(doc), 'A paste'));
            } catch (error) {
              lifetime.report('editor:transfer', error);
              notify(errorText(error));
            }
          });
          return;
        }
      } catch (error) {
        lifetime.report('editor:transfer', error);
      } finally {
        abort.abort();
      }
      const following = run.next();
      next = following.done ? undefined : following.value;
    }
    await this.insert(note, async () => {
      if (!isValid()) {
        notify(I18n['com.affine.plugins.doc-changed']());
      } else if (!(await pass())) {
        notify(I18n['com.affine.plugins.transfer-lost']());
      }
    });
  }
}
