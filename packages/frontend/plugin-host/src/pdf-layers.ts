import { I18n } from '@affine/i18n';

import { currentLanguage } from './i18n';
import { stableText } from './json';
import type { Annotation, Region, Size } from './pdf-types';

const colors = {
  yellow: '#f4bf18',
  green: '#16ab73',
  blue: '#3182ce',
  pink: '#db5589',
};
const rendered = new WeakMap<HTMLElement, { key: string; node: HTMLElement }>();

export function markRegion(layer: HTMLElement, size: Size, area: Region) {
  const box = layer.ownerDocument.createElement('div');
  Object.assign(box.style, {
    position: 'absolute',
    pointerEvents: 'none',
    left: (area.x / size.width) * 100 + '%',
    top: (area.y / size.height) * 100 + '%',
    width: (area.width / size.width) * 100 + '%',
    height: (area.height / size.height) * 100 + '%',
  });
  box.setAttribute('aria-hidden', 'true');
  layer.append(box);
  return box;
}

export type VisibleNote = Annotation & { plugin: string };

/** A single keyboard and touch control keeps overlapping regions usable.
 * Highlights ignore input so the text underneath is still selectable. */
export function drawAnnotations(
  layer: HTMLElement,
  size: Size,
  notes: VisibleNote[]
) {
  const prior = rendered.get(layer);
  const key = stableText(notes);
  if (prior?.key === key && prior.node.parentElement === layer) return;
  prior?.node.remove();
  rendered.delete(layer);
  if (!notes.length) return;
  const document = layer.ownerDocument;
  const root = document.createElement('div');
  root.dataset.pdfNotes = '';
  const menu = document.createElement('details');
  const label = I18n['com.affine.plugins.pdf.note']();
  const summary = document.createElement('summary');
  const count = new Intl.NumberFormat(currentLanguage()).format(notes.length);
  summary.setAttribute('aria-label', label + ' ' + count);
  summary.title = label;
  summary.textContent = '✎ ' + count;
  Object.assign(menu.style, {
    position: 'absolute',
    insetInlineStart: '6px',
    top: '6px',
    pointerEvents: 'auto',
    backgroundColor: 'Canvas',
    color: 'CanvasText',
    borderRadius: '8px',
    border: '1px solid #80808066',
    font: '14px/1.5 sans-serif',
    maxWidth: 'min(320px, calc(100% - 12px))',
    maxHeight: 'calc(100% - 12px)',
    overflow: 'auto',
    userSelect: 'none',
  });
  Object.assign(summary.style, {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    cursor: 'pointer',
    minWidth: '44px',
    minHeight: '44px',
  });
  menu.append(summary);
  menu.addEventListener('click', event => event.stopPropagation());
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape' && menu.open) {
      event.preventDefault();
      event.stopPropagation();
      menu.open = false;
      summary.focus({ preventScroll: true });
    }
  });
  for (const note of notes) {
    const color = colors[note.color];
    const box = markRegion(root, size, note.region);
    box.dataset.pdfHighlight = note.id;
    box.style.backgroundColor = color + '42';
    box.style.boxShadow = 'inset 0 -2px ' + color;
    const item = document.createElement('div');
    item.setAttribute('role', 'note');
    Object.assign(item.style, {
      margin: '6px',
      padding: '4px 8px',
      borderInlineStart: '4px solid ' + color,
      overflowWrap: 'anywhere',
    });
    const text = document.createElement('div');
    text.dir = 'auto';
    text.textContent = note.text;
    const source = document.createElement('small');
    source.dir = 'ltr';
    source.textContent = note.plugin;
    item.append(text, source);
    menu.append(item);
  }
  root.append(menu);
  layer.append(root);
  rendered.set(layer, { key, node: root });
}
