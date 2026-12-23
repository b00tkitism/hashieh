import { I18n } from '@affine/i18n';
import type { EditorHost } from '@blocksuite/affine/std';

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
import { isSameSelection, isTargetValid, type Target } from './targets';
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
  /** Do what the app would have done. */
  pass(): void;
};

const isMatch = (pattern: string, type: string) =>
  pattern.endsWith('/*')
    ? type.startsWith(pattern.slice(0, -1))
    : pattern === type;

/** Browsers empty the original once its event is over. */
function readAll(source: DataTransfer) {
  const strings = new Map<string, string>();
  for (const type of source.types) {
    if (type !== 'Files') {
      strings.set(type, source.getData(type));
    }
  }
  return { strings, files: [...source.files] };
}

function sendAgain(
  event: ClipboardEvent | DragEvent,
  { strings, files }: ReturnType<typeof readAll>
) {
  const data = new DataTransfer();
  strings.forEach((value, type) => data.setData(type, value));
  files.forEach(file => data.items.add(file));
  const init = { bubbles: true, cancelable: true, composed: true };
  const isPaste = event instanceof ClipboardEvent;
  const again = isPaste
    ? new ClipboardEvent('paste', init)
    : new DragEvent('drop', {
        ...init,
        clientX: event.clientX,
        clientY: event.clientY,
        screenX: event.screenX,
        screenY: event.screenY,
      });
  // Firefox drops data that is passed to the constructor.
  Object.defineProperty(again, isPaste ? 'clipboardData' : 'dataTransfer', {
    value: data,
  });
  return again;
}

/** Pastes and drops in notes that a plugin turns into something else. */
export class Transfers {
  private readonly handlers = new Ordered<Handler>();
  private readonly passed = new WeakSet<Event>();
  /** Something of the app is being dragged, such as a block. */
  private dragging = false;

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
      pass: () => {
        const again = sendAgain(event, content);
        this.passed.add(again);
        (event.target ?? note).dispatchEvent(again);
        const text = strings.get('text/plain');
        if (!again.defaultPrevented && text) {
          // What the browser would do with the original.
          document.execCommand('insertText', false, text);
        }
      },
    };
    const run = this.ask(transfer, handlers);
    // Handlers that decline at once leave the event to the app, untouched.
    const first = run.next();
    if (!first.done) {
      event.preventDefault();
      event.stopImmediatePropagation();
      this.finish(transfer, run, first.value).catch(console.error);
    }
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
          owner.checkWrite();
          if (!isValid()) {
            break;
          }
          try {
            doc.transact(() => assertSynchronous(edit(doc), 'A paste'));
          } catch (error) {
            lifetime.report('editor:transfer', error);
            notify(errorText(error));
          }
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
    const page = this.page();
    if (!page || !isValid()) {
      notify(I18n['com.affine.plugins.doc-changed']());
      return;
    }
    // The app puts it where the caret is.
    if (
      transfer.data.kind === 'paste' &&
      !isSameSelection(page.selected(note), targets)
    ) {
      page.select(note, targets);
    }
    pass();
  }
}
