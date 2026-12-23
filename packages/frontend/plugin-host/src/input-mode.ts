import { PluginError } from './errors';
import type { Page } from './input-shared';

export type InputMode = {
  blockTextInput: boolean;
  caret?: 'bar' | 'block';
  label?: string;
};

const style = `
.affine-ext-caret {
  position: fixed;
  z-index: 1;
  pointer-events: none;
  background: var(--affine-v2-text-primary, CanvasText);
  opacity: 0.4;
}
.affine-ext-mode {
  position: fixed;
  z-index: 1;
  pointer-events: none;
  padding: 2px 8px;
  border-radius: 4px;
  background: var(--affine-v2-text-primary, CanvasText);
  color: var(--affine-v2-layer-background-primary, Canvas);
  font: 500 12px/1.5 var(--affine-font-family, system-ui);
}
@media (forced-colors: active) {
  .affine-ext-caret { background: Highlight; forced-color-adjust: none }
}
.affine-ext-block-caret { caret-color: transparent }
`;

/** Shows the mode of a plugin: its name, and the caret as a block. */
export class ModeView {
  private elements?: Record<'style' | 'caret' | 'label', HTMLElement>;
  private frame = 0;
  private hidden?: Element;

  check({ blockTextInput, caret = 'bar', label = '' }: InputMode): InputMode {
    if (
      typeof blockTextInput !== 'boolean' ||
      !['bar', 'block'].includes(caret) ||
      typeof label !== 'string' ||
      label.length > 40
    ) {
      throw new PluginError(
        'invalid',
        'Expected blockTextInput, a caret and a label of up to 40 characters'
      );
    }
    return { blockTextInput, caret, label: label.trim() };
  }

  show(mode: InputMode | undefined, page: () => Page | undefined) {
    cancelAnimationFrame(this.frame);
    if (!mode || (mode.caret !== 'block' && !mode.label)) {
      this.hideNative();
      Object.values(this.elements ?? {}).forEach(element => element.remove());
      this.elements = undefined;
      return;
    }
    const { label } = (this.elements ??= this.create());
    // Screen readers announce a change of the text, and not a new element.
    label.textContent = mode.label ?? '';
    // Typing, scrolling, canvas gestures and layout all move the caret, and
    // only some of them send an event. Hidden pages have no frames.
    const tick = () => {
      this.draw(mode, page());
      this.frame = requestAnimationFrame(tick);
    };
    tick();
  }

  private create() {
    const elements = {
      style: document.createElement('style'),
      caret: document.createElement('div'),
      label: document.createElement('div'),
    };
    elements.style.textContent = style;
    elements.caret.className = 'affine-ext-caret';
    elements.caret.setAttribute('aria-hidden', 'true');
    elements.label.className = 'affine-ext-mode';
    elements.label.setAttribute('role', 'status');
    elements.label.dir = 'auto';
    document.body.append(...Object.values(elements));
    return elements;
  }

  private hideNative(note?: Element) {
    if (this.hidden !== note) {
      this.hidden?.classList.remove('affine-ext-block-caret');
      note?.classList.add('affine-ext-block-caret');
      this.hidden = note;
    }
  }

  private draw(mode: InputMode, page: Page | undefined) {
    if (!this.elements) {
      return;
    }
    const { caret, label } = this.elements;
    const note = page?.current();
    const pane = note?.isConnected
      ? (note.closest('.affine-page-viewport') ?? note).getBoundingClientRect()
      : undefined;
    label.hidden = !mode.label || !pane;
    if (pane) {
      label.style.left = `${Math.max(pane.left, 0) + 12}px`;
      label.style.bottom = `${Math.max(innerHeight - pane.bottom, 0) + 12}px`;
    }
    const at =
      mode.caret === 'block' && note && page?.hasFocus(note)
        ? page.caret(note)
        : undefined;
    let box: DOMRect | undefined;
    if (page && note && at) {
      const next = at.text.codePointAt(at.offset);
      const place = { ...at.at, offset: at.offset, selected: undefined };
      // The character after the caret, or some space at the end of a line.
      const length =
        next === undefined || next === 10
          ? 0
          : String.fromCodePoint(next).length;
      [box] = page.rects(note, { ...place, length });
      if (box && !box.width) {
        const width = Math.round(box.height / 2);
        const rtl = getComputedStyle(note).direction === 'rtl';
        box = new DOMRect(
          rtl ? box.x - width : box.x,
          box.y,
          width,
          box.height
        );
      }
    }
    caret.hidden = !box;
    if (box) {
      Object.assign(caret.style, {
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.width}px`,
        height: `${box.height}px`,
      });
    }
    this.hideNative(box ? note : undefined);
  }
}
