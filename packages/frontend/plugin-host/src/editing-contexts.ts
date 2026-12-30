import { I18n } from '@affine/i18n';
import type { EditorHost } from '@blocksuite/affine/std';

import type { AccessContext } from './access-session';
import { hasPicker, List } from './completion';
import type { GetNote } from './doc-edit';
import { type Edit, focusedField, unchanged } from './editing-fields';
import { editingSource, type Source } from './editing-rules';
import { type EditingSession, editingSession } from './editing-session';
import { PluginError } from './errors';
import { isComposing } from './keybindings';
import { topModal } from './toasts';

type Current = () => EditorHost | undefined;
type Choice = {
  search: EditingSession;
  item: { title: string; text: string };
  start: number;
};
type Reason = 'type' | 'delete' | 'validate';

const unavailable = () => I18n['com.affine.plugins.action-unavailable']();

/** One local edit and the UI for its still-current results. */
class Review {
  private list?: List<Choice>;
  private readonly rows: Choice[] = [];
  private readonly stop = new AbortController();
  private writing = false;
  private choosing = false;
  private message?: string;

  constructor(
    private readonly edit: Edit,
    private readonly current: Current,
    private readonly again: () => void,
    done: (review: Review) => void
  ) {
    edit.text.observe(this.close);
    this.stop.signal.addEventListener(
      'abort',
      () => {
        if (!this.writing) edit.text.unobserve(this.close);
        this.list?.close();
        this.list = undefined;
        done(this);
      },
      { once: true }
    );
  }

  close = () => this.stop.abort();

  private readonly live = () => {
    if (this.stop.signal.aborted) return false;
    if (this.writing) return true;
    try {
      return (
        unchanged(this.edit, this.current()) &&
        !hasPicker(this.edit.editor) &&
        (topModal()?.contains(this.edit.element) ?? true)
      );
    } catch {
      return false;
    }
  };

  verify() {
    if (!this.live()) this.close();
  }

  private show() {
    if (!this.live()) return this.close();
    if (!this.message && !this.rows.length) return;
    if (!this.list) {
      const { element, inline, offset } = this.edit;
      const position = () => {
        if (!element.isConnected || this.current() !== this.edit.editor) return;
        return (
          inline
            ?.toDomRange({ index: offset, length: 0 })
            ?.getBoundingClientRect() ?? element.getBoundingClientRect()
        );
      };
      this.list = new List<Choice>(
        document.activeElement ?? element,
        position,
        this.choose,
        this.close,
        this.key
      );
    }
    this.list.show(this.rows, false, this.message);
  }

  private readonly key = (event: KeyboardEvent) => {
    if (
      event.defaultPrevented ||
      isComposing(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !this.live()
    )
      return;
    if (event.key === 'Escape') {
      event.preventDefault();
      this.close();
    } else if (this.list?.active) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        this.list.step(event.key === 'ArrowDown' ? 1 : -1);
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        this.choose(this.list.active);
      }
    }
  };

  /** A touch keyboard may send a line break without a keydown. */
  enter() {
    if (!this.list?.active || !this.live()) return false;
    this.choose(this.list.active);
    return true;
  }

  private readonly choose = ({ search, start, item }: Choice) => {
    this.apply(search, start, item.text).catch(this.close);
  };

  private async apply(session: EditingSession, start: number, text: string) {
    if (!this.live() || this.choosing) return;
    this.choosing = true;
    this.list?.close();
    this.list = undefined;
    this.rows.length = 0;
    try {
      const applied = await session.commit(start, text, () => {
        this.edit.text.unobserve(this.close);
        this.writing = true;
      });
      if (applied && !this.stop.signal.aborted) {
        this.close();
        this.again();
        return;
      }
    } catch {
      // A stale or inaccessible target is never retried or replaced wholesale.
    }
    if (!this.stop.signal.aborted && this.writing)
      this.edit.text.observe(this.close);
    this.writing = false;
    this.message ??= unavailable();
    this.show();
  }

  private async suggestions(search: EditingSession) {
    if (!search.source.complete) return;
    try {
      search.current();
      const items = await search.source.complete(this.edit, search.signal);
      search.current();
      if (this.choosing) return;
      for (const choice of items) {
        if (this.rows.length >= 24) break;
        this.rows.push({ ...choice, search });
      }
    } catch {
      if (this.choosing || search.signal.aborted) return;
      this.message ??= unavailable();
    }
    this.show();
  }

  async run(sources: Source[], reason: Reason) {
    const sessions = await Promise.all(
      sources.map(async source => {
        let session: EditingSession | undefined;
        try {
          session = editingSession(source, this.edit, this.stop, this.live);
          await session.authorize();
          return session;
        } catch (error) {
          session?.dispose();
          if (error instanceof PluginError && error.code === 'offline') {
            this.message ??= I18n.t('com.affine.plugins.global-search.offline');
          }
          return;
        }
      })
    );
    if (!this.live()) return this.close();
    const ready = sessions.filter(
      (session): session is EditingSession => !!session
    );
    // Always report advisory validation for what the user actually typed,
    // including inputs for which a replacement or provider subsequently fails.
    for (const session of ready) {
      try {
        session.current();
        const feedback = session.source.validate?.(this.edit);
        if (feedback) this.message ??= feedback;
      } catch {
        if (session.signal.aborted) return;
        this.message ??= unavailable();
      }
    }
    this.show();
    if (reason === 'type') {
      for (const session of ready) {
        try {
          session.current();
          const result = session.source.rule?.(this.edit);
          if (result)
            return await this.apply(session, result.start, result.text);
        } catch {
          if (session.signal.aborted) return;
          this.message ??= unavailable();
          this.show();
        }
      }
    }
    if (reason !== 'validate')
      await Promise.all(ready.map(session => this.suggestions(session)));
    if (!this.list && !this.choosing) this.close();
  }
}

/** Hooks only run after native input commits in this window. Reading a field,
 * applying a remote update or moving the caret never starts an input rule. */
export class EditingContexts {
  private readonly sources = new Map<string, Source>();
  private frame = 0;
  private composing?: Edit;
  private review?: Review;
  constructor(private readonly current: Current) {}

  register(context: AccessContext, raw: unknown, get: GetNote) {
    const source = editingSource(context, raw, get);
    if (this.sources.has(source.key))
      throw new PluginError('conflict', 'Duplicate editing context');
    if (
      [...this.sources.values()].filter(
        item => item.context.entry === context.entry
      ).length >= 4
    )
      throw new PluginError(
        'limit',
        'Up to four editing contexts per extension'
      );
    if (!this.sources.size) this.listen('addEventListener');
    this.sources.set(source.key, source);
    return context.entry.lifetime.add(() => {
      this.sources.delete(source.key);
      this.close();
      if (!this.sources.size) this.listen('removeEventListener');
    }, 'editor-fields');
  }

  private listen(change: 'addEventListener' | 'removeEventListener') {
    window[change]('beforeinput', this.input, true);
    window[change]('compositionstart', this.startComposition, true);
    window[change]('compositionend', this.input, true);
    window[change]('blur', this.close);
    window[change]('focusout', this.close, true);
    document[change]('visibilitychange', this.close);
    document[change]('selectionchange', this.moved, true);
  }

  private readonly close = () => {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.composing = undefined;
    this.review?.close();
    this.review = undefined;
  };
  private readonly moved = () => this.review?.verify();

  private readonly startComposition = () => {
    this.close();
    const editor = this.current();
    if (editor) this.composing = this.capture(editor, true);
  };

  private readonly input = (event: Event) => {
    if (
      event.defaultPrevented ||
      !event.isTrusted ||
      !(event instanceof InputEvent || event instanceof CompositionEvent)
    )
      return;
    if (event instanceof InputEvent) {
      if (event.isComposing) return;
      if (
        ['insertParagraph', 'insertLineBreak'].includes(event.inputType) &&
        this.review?.enter()
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
    const started = this.composing;
    this.close();
    const editor = this.current();
    const origin = event.target;
    if (!editor || !(origin instanceof Element)) return;
    const type = event instanceof InputEvent ? event.inputType : 'insertText';
    const reason =
      ['insertText', 'insertReplacementText'].includes(type) && event.data
        ? 'type'
        : type.startsWith('delete')
          ? 'delete'
          : 'validate';
    const old =
      event instanceof InputEvent ? this.capture(editor, true) : started;
    if (!old || !(origin.contains(old.element) || old.element.contains(origin)))
      return;
    const registered = [...this.sources.values()].flatMap(source => {
      if (!source.targets.includes(old.field.target)) return [];
      const { host, entry } = source.context;
      try {
        const account = host.dataAccount;
        const signals = [
          host.binding.session,
          ...source.required.map(name => host.grants.signal(entry, name)),
        ];
        return [
          {
            source,
            stillGranted: () =>
              account === host.dataAccount &&
              signals.every(signal => !signal.aborted),
          },
        ];
      } catch {
        return [];
      }
    });
    if (!registered.length) return;
    const inserted = event.data ?? '';
    // BlockSuite can finish an IME commit and redraw the caret asynchronously.
    // New input or leaving the field cancels this callback before it can run.
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const edit = this.capture(editor);
      if (
        !edit ||
        !(origin.contains(edit.element) || edit.element.contains(origin)) ||
        old.text !== edit.text ||
        old.element !== edit.element ||
        old.before === edit.before
      )
        return;
      const candidates = registered
        .filter(record => record.stillGranted())
        .map(record => record.source);
      // The caret can move to a pre-existing identical suffix during redraw.
      // A suffix match alone does not establish which characters were typed.
      if (
        reason === 'type' &&
        (edit.offset !== old.offset + inserted.length ||
          edit.before !==
            old.before.slice(0, old.offset) +
              inserted +
              old.before.slice(old.offset + old.selected))
      ) {
        this.inspect(edit, 'validate', candidates);
        return;
      }
      this.inspect(edit, reason, candidates);
    });
  };

  private capture(editor: EditorHost, initial = false) {
    try {
      if (this.current() === editor) return focusedField(editor, initial);
    } catch {
      // The native editor can disappear, change modes or detach mid-event.
    }
    return;
  }

  private inspect(edit: Edit, reason: Reason, candidates: Source[]) {
    const sources = candidates.filter(
      source =>
        this.sources.get(source.key) === source &&
        source.targets.includes(edit.field.target) &&
        (reason !== 'validate' || source.validate)
    );
    if (!sources.length) return;
    const again = () => {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        const now = this.capture(edit.editor);
        if (now && now.text === edit.text && now.element === edit.element)
          this.inspect(now, 'validate', sources);
      });
    };
    const review = (this.review = new Review(
      edit,
      this.current,
      again,
      closed => {
        if (this.review === closed) this.review = undefined;
      }
    ));
    void review.run(sources, reason).catch(review.close);
  }
}
