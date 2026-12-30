import type { Store } from '@blocksuite/store';
import * as Y from 'yjs';

import { TextSelection } from '../selection/index.js';

/**
 * The transformer config with the `PastePlace` of a paste that does not follow
 * the selection.
 */
export const PASTE_PLACE = 'pastePlace';

type Delta = { insert?: unknown; retain?: number; delete?: number }[];
/** Offsets in a text. */
type Span = { from: number; to: number };
type Run = { id: string; at: number; text: string };

const stringOf = (insert: unknown) =>
  typeof insert === 'string' ? insert : '\uFFFC';
const textOf = (yText: Y.Text) =>
  (yText.toDelta() as Delta).map(({ insert }) => stringOf(insert)).join('');

/**
 * Where a paste goes, while its content loads and the document changes. Text
 * keeps its block only while it is edited: Enter, a join and another block type
 * put it into another block, and delete it here.
 */
export class PastePlace {
  /** The block with the text, which goes to other blocks with it. */
  private _line?: string;

  private _span: Span = { from: 0, to: 0 };

  private _text = '';

  /** The paste goes behind the first of these that is left. */
  private _above: string[] = [];

  // Text is deleted here and inserted there in two transactions, in any order.
  private _lost?: { text: string; span: Span };

  private _added: Run[] = [];

  private _disposed = false;

  private get _blocks() {
    return this._store.spaceDoc.getMap<Y.Map<unknown>>('blocks');
  }

  constructor(
    private readonly _store: Store,
    private readonly _selection: TextSelection | null,
    private _parent?: string,
    private readonly _index?: number
  ) {
    if (_selection) {
      const { blockId, index, length } = _selection.from;
      this._line = blockId;
      this._span = { from: index, to: index + length };
    }
    if (_parent && _index) {
      const above = _store.getModelById(_parent)?.children.slice(0, _index);
      this._above = above?.map(({ id }) => id).reverse() ?? [];
    }
    this._update();
    this._blocks.observeDeep(this._onChange);
  }

  dispose() {
    if (!this._disposed) {
      this._disposed = true;
      this._blocks.unobserveDeep(this._onChange);
    }
  }

  /** Null if there is no text to paste into, or no longer. */
  get selection(): TextSelection | null {
    const yText = this._yText(this._line);
    if (!this._selection || !this._line || !yText) {
      return null;
    }
    const index = Math.min(this._span.from, yText.length);
    const end = Math.min(this._span.to, yText.length);
    const { to, reverse } = this._selection;
    return new TextSelection({
      from: { blockId: this._line, index, length: Math.max(end - index, 0) },
      to,
      reverse,
    });
  }

  /** Where blocks go. */
  get position(): { parent?: string; index?: number } {
    this._update();
    const parent = this._parent;
    if (!parent || !this._above.length) {
      return { parent, index: this._index };
    }
    const children = this._store.getModelById(parent)?.children ?? [];
    const above = this._above.find(id =>
      children.some(child => child.id === id)
    );
    return { parent, index: children.findIndex(({ id }) => id === above) + 1 };
  }

  private _yText(id?: string) {
    const yText = id && this._blocks.get(id)?.get('prop:text');
    return yText instanceof Y.Text ? yText : undefined;
  }

  /** Remember the text and what is around it, for when it is deleted. */
  private _update() {
    const yText = this._yText(this._line);
    if (yText) {
      this._text = textOf(yText);
    }
    const [id] = this._above;
    const model = id && this._store.getModelById(id);
    const parent = model && this._store.getParent(model);
    if (parent) {
      this._parent = parent.id;
      const ids = parent.children.map(child => child.id);
      this._above = ids.slice(0, ids.indexOf(id) + 1).reverse();
    }
  }

  private readonly _onChange = (
    events: Y.YEvent<Y.AbstractType<unknown>>[]
  ) => {
    if (!this._line) {
      this._update();
      return;
    }
    const isIdle = !this._lost && !this._added.length;
    for (const event of events) {
      const { target, path } = event;
      if (target === this._blocks) {
        for (const [id, { action }] of event.keys) {
          const yText = this._yText(id);
          if (action === 'delete' && id === this._line) {
            this._lost = { text: this._text, span: this._span };
          } else if (yText) {
            this._added.push({ id, at: 0, text: textOf(yText) });
          }
        }
      } else if (path.length === 2 && path[1] === 'prop:text') {
        const id = String(path[0]);
        this._collect(id, event.delta as Delta);
        if (id === this._line) {
          this._shift(event.delta as Delta);
        }
      }
    }
    this._followText();
    this._update();
    if (isIdle && (this._lost || this._added.length)) {
      queueMicrotask(() => {
        this._lost = undefined;
        this._added = [];
      });
    }
  };

  private _collect(id: string, delta: Delta) {
    let at = 0;
    let run: Run | undefined;
    for (const { insert, retain = 0 } of delta) {
      if (insert !== undefined) {
        if (!run) {
          run = { id, at, text: '' };
          this._added.push(run);
        }
        const text = stringOf(insert);
        run.text += text;
        at += text.length;
      } else if (retain) {
        run = undefined;
        at += retain;
      }
    }
  }

  private _shift(delta: Delta) {
    const { from, to } = this._span;
    // What is typed at the caret goes behind the paste, and what is typed at
    // the start of selected text is not replaced.
    const isBefore = (at: number, point: number) =>
      at < point || (at === point && point === from && from < to);
    let start = from;
    let end = to;
    let at = 0;
    for (const { insert, retain = 0, delete: deleted = 0 } of delta) {
      if (insert !== undefined) {
        const { length } = stringOf(insert);
        if (isBefore(at, from)) start += length;
        if (isBefore(at, to)) end += length;
      } else if (deleted) {
        if (at <= from && at < to && to <= at + deleted) {
          this._lost = {
            text: this._text.slice(at, at + deleted),
            span: { from: from - at, to: to - at },
          };
        }
        start -= Math.min(deleted, Math.max(from - at, 0));
        end -= Math.min(deleted, Math.max(to - at, 0));
      }
      at += retain + deleted;
    }
    this._span = { from: start, to: Math.max(start, end) };
  }

  /** Go to the block that got the deleted text. */
  private _followText() {
    if (!this._lost) {
      return;
    }
    const { text, span } = this._lost;
    let best: (Run & { same: number }) | undefined;
    for (const run of this._added) {
      const yText = this._yText(run.id);
      const end = run.at + run.text.length;
      if (!yText || textOf(yText).slice(run.at, end) !== run.text) {
        continue;
      }
      // A selection over several lines loses the start of its last line.
      let same = 0;
      while (
        same < Math.min(text.length, run.text.length) &&
        text.at(-1 - same) === run.text.at(-1 - same)
      ) {
        same++;
      }
      if (same > (best?.same ?? 0) && span.from >= text.length - same) {
        best = { ...run, same };
      }
    }
    if (!best) {
      return;
    }
    const moved = best.at + best.text.length - text.length;
    this._span = { from: span.from + moved, to: span.to + moved };
    this._lost = undefined;
    if (best.id !== this._line) {
      this._line = best.id;
      const model = this._store.getModelById(best.id);
      if (model) {
        this._above = [this._store.getAnchor(model).id];
      }
    }
  }
}
