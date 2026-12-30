import type { PDFConnection } from '../types/pdf';
import { PluginError } from './errors';
import type { Region, Size } from './pdf-types';

const selector = '[data-affine-pdf-annotations]';

/** These nodes are mounted only for actual pages. Thumbnails, placeholders
 * and extension overlays have no page coordinates of their own. */
export function layers(source: PDFConnection, paintedOnly = true) {
  return [...source.root.querySelectorAll<HTMLElement>(selector)].filter(
    node =>
      node.parentElement &&
      (!paintedOnly || node.parentElement.querySelector(':scope > canvas')) &&
      !node.parentElement.closest(selector + ',.affine-ext-slot')
  );
}

function intersection(
  box: DOMRect,
  viewport: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>,
  size: Size
): Region | undefined {
  const x = Math.max(box.left, viewport.left);
  const y = Math.max(box.top, viewport.top);
  const right = Math.min(box.right, viewport.right);
  const bottom = Math.min(box.bottom, viewport.bottom);
  if (!(x < right && y < bottom && box.width > 0 && box.height > 0)) return;
  return {
    x: ((x - box.left) / box.width) * size.width,
    y: ((y - box.top) / box.height) * size.height,
    width: ((right - x) / box.width) * size.width,
    height: ((bottom - y) / box.height) * size.height,
  };
}

function selectionIn(layer: HTMLElement, box: DOMRect, size: Size) {
  const value = layer.ownerDocument.getSelection();
  if (!value || value.isCollapsed || value.rangeCount !== 1) return null;
  const range = value.getRangeAt(0);
  // A range can start on the page and finish in another document, the
  // annotation list or a plugin slot. Never return the surrounding content.
  if (
    !layer.contains(range.startContainer) ||
    !layer.contains(range.endContainer)
  )
    return null;
  const text = range.toString();
  if (text.length > 4096)
    throw new PluginError('limit', 'Select a shorter passage');
  if (!text.trim()) return null;
  const region = intersection(box, range.getBoundingClientRect(), size);
  return region ? { text, region } : null;
}

export function visiblePage(source: PDFConnection, wanted?: number) {
  const viewport = source.viewport();
  if (!viewport?.isConnected) return;
  const bounds = viewport.getBoundingClientRect();
  const window = viewport.ownerDocument.defaultView;
  const clip = {
    left: Math.max(0, bounds.left),
    top: Math.max(0, bounds.top),
    right: Math.min(bounds.right, window?.innerWidth ?? bounds.right),
    bottom: Math.min(bounds.bottom, window?.innerHeight ?? bounds.bottom),
  };
  // Embedded pages are inside the note scroller. The embedding container
  // itself can be taller than the pane, particularly in split view.
  if (source.kind === 'embedded' && window) {
    for (
      let node = viewport.parentElement;
      node && node !== viewport.ownerDocument.body;
      node = node.parentElement
    ) {
      const style = window.getComputedStyle(node);
      const clipsX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX);
      const clipsY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY);
      if (!clipsX && !clipsY) continue;
      const rect = node.getBoundingClientRect();
      if (clipsX) {
        clip.left = Math.max(clip.left, rect.left);
        clip.right = Math.min(clip.right, rect.right);
      }
      if (clipsY) {
        clip.top = Math.max(clip.top, rect.top);
        clip.bottom = Math.min(clip.bottom, rect.bottom);
      }
    }
  }
  const selection =
    source.kind === 'viewer' && wanted === undefined
      ? viewport.ownerDocument.getSelection()
      : null;
  const range =
    selection && !selection.isCollapsed && selection.rangeCount === 1
      ? selection.getRangeAt(0)
      : null;
  let best:
    | {
        layer: HTMLElement;
        size: Size;
        box: DOMRect;
        page: number;
        visible: Region;
        area: number;
      }
    | undefined;
  for (const layer of layers(source)) {
    const page = Number(layer.dataset.affinePdfAnnotations);
    const size = source.pages[page];
    if (!size || (wanted !== undefined && wanted !== page)) continue;
    const box = layer.getBoundingClientRect();
    const visible = intersection(box, clip, size);
    if (!visible) continue;
    const area =
      ((visible.width * visible.height) / (size.width * size.height)) *
      box.width *
      box.height;
    if (range) {
      const content = layer.parentElement?.querySelector(
        ':scope > [data-affine-pdf-text="ready"]'
      );
      if (
        content?.contains(range.startContainer) &&
        content.contains(range.endContainer)
      )
        return { layer, size, box, page, visible, area };
    }
    if (!best || area > best.area)
      best = { layer, size, box, page, visible, area };
  }
  return best;
}

export function position(
  source: PDFConnection,
  viewerId: string,
  wanted?: number
) {
  const current = visiblePage(source, wanted);
  if (!current) return;
  const { layer, box, page, size, visible } = current;
  const content =
    source.kind === 'viewer'
      ? layer.parentElement?.querySelector<HTMLElement>(
          ':scope > [data-affine-pdf-text]'
        )
      : null;
  const status = content?.dataset.affinePdfText;
  return {
    viewerId,
    blockId: source.model.id,
    kind: source.kind,
    blobId: source.blobId,
    page,
    pageCount: source.pages.length,
    width: size.width,
    height: size.height,
    visible,
    textLayer:
      source.kind === 'embedded' || status === 'unavailable'
        ? ('unavailable' as const)
        : status === 'ready'
          ? ('ready' as const)
          : ('loading' as const),
    selection:
      status === 'ready' && content ? selectionIn(content, box, size) : null,
  };
}
