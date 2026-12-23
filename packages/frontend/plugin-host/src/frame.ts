import type { EditorHost } from '@blocksuite/affine/std';

import type { Disposable } from './lifetime';

/** What of its line a block can show in its view. */
export type Part = 'text' | 'children';

const slotAttribute = 'data-ext-slot';
const partClasses = {
  text: 'affine-paragraph-rich-text-wrapper',
  children: 'affine-block-children-container',
};

/** The line around a block, if that is a place for a frame. */
export const lineAround = (block: Element) =>
  block.closest<HTMLElement>('.affine-paragraph-block-container');

/**
 * Shows the view of a block around the text or the children of its line.
 *
 * AFFiNE renders these parts. Their elements move into the slots of the view
 * and back, so that typing, selecting and merging stay AFFiNE's own. The view is
 * beside the block and not in it, as the block is one of those children.
 */
export class Frame {
  readonly element = document.createElement('div');
  private readonly slots = new Map<Part, HTMLElement>();
  /** The parts that are in a slot, with a mark at the place they left. */
  private readonly moved = new Map<HTMLElement, Comment>();
  private readonly host: EditorHost | null;
  private readonly fenced = new WeakSet<Element>();
  private readonly observer = new MutationObserver(changes => {
    // Not each time that the user edits a line.
    if (
      !this.isComposing &&
      changes.some(({ target }) => !this.slotAround(target))
    ) {
      this.settle();
    }
  });

  constructor(
    readonly line: HTMLElement,
    private readonly fail: (error: Error) => void
  ) {
    this.host = line.closest<EditorHost>('editor-host');
    this.element.className = 'affine-ext-frame';
    line.prepend(this.element);
    this.observer.observe(this.element, { childList: true, subtree: true });
  }

  /**
   * Whether the user composes a text that replaces several lines. The browser
   * has then removed those lines from the page, and maybe the block. Moving the
   * line with the text would end that. The editor deletes the lines itself
   * afterwards and renders the note again.
   */
  private get isComposing() {
    return !!this.host?.range.binding?.isComposing;
  }

  /** The slot in the view that shows a node of the note, if one does. */
  slotAround(node: Node) {
    const element = node instanceof Element ? node : node.parentElement;
    const slots = [...this.slots.values()];
    return slots.find(slot => slot.contains(element));
  }

  show(part: Part, slot: HTMLElement): Disposable {
    this.slots.get(part)?.removeAttribute(slotAttribute);
    this.slots.set(part, slot);
    slot.setAttribute(slotAttribute, part);
    this.settle();
    return {
      dispose: () => {
        if (this.slots.get(part) === slot) {
          this.slots.delete(part);
          slot.removeAttribute(slotAttribute);
          this.settle();
        }
      },
    };
  }

  /** Put the parts where they belong. The view may just be changing. */
  settle() {
    const text = this.slots.get('text');
    const children = this.slots.get('children');
    for (const [part, slot] of this.slots) {
      // The editor looks for the text of a line before that of its children.
      const isSwapped =
        part === 'children' &&
        !!text &&
        this.element.contains(text) &&
        !(
          text.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING
        );
      if (isSwapped && this.element.contains(slot)) {
        this.fail(new Error('Put the text before the children'));
      }
      this.place(part, this.element.contains(slot) && !isSwapped && slot);
    }
    if (!text) {
      this.place('text', false);
    }
    if (!children) {
      this.place('children', false);
    }
    this.fence(this.element);
    this.observer.takeRecords();
  }

  dispose() {
    if (this.isComposing) {
      this.host?.addEventListener('compositionend', () => this.dispose(), {
        capture: true,
        once: true,
      });
      return;
    }
    this.observer.disconnect();
    for (const slot of this.slots.values()) {
      slot.removeAttribute(slotAttribute);
    }
    this.slots.clear();
    this.place('text', false);
    this.place('children', false);
    this.element.remove();
  }

  private place(part: Part, slot: HTMLElement | false) {
    const name = partClasses[part];
    const home = this.line.querySelector<HTMLElement>(`:scope > .${name}`);
    const away = [...this.moved.keys()].find(el => el.classList.contains(name));
    const element = away ?? home;
    if (!element) {
      return;
    }
    if (slot) {
      if (element.parentElement !== slot) {
        if (!away) {
          const mark = document.createComment('');
          element.before(mark);
          this.moved.set(element, mark);
        }
        slot.append(element);
      }
    } else if (away) {
      this.moved.get(away)?.replaceWith(away);
      this.moved.delete(away);
    }
  }

  /**
   * The view is not text of the note, apart from its slots. They have to be in
   * the same editable element as the lines around the block, so that a
   * selection can go from there into a slot.
   */
  private fence(element: Element) {
    const slots = [...this.slots.values()];
    for (const child of element.children) {
      // A drawing has no text, nor place for a slot.
      if (!(child instanceof HTMLElement)) {
        continue;
      }
      if (slots.includes(child)) {
        this.open(child);
      } else if (slots.some(slot => child.contains(slot))) {
        this.open(child);
        this.fence(child);
      } else if (!child.hasAttribute('contenteditable')) {
        this.fenced.add(child);
        child.setAttribute('contenteditable', 'false');
        child.dataset.rangeSyncExclude = 'true';
      }
    }
  }

  private open(element: HTMLElement) {
    if (this.fenced.delete(element)) {
      element.removeAttribute('contenteditable');
      delete element.dataset.rangeSyncExclude;
    }
  }
}
