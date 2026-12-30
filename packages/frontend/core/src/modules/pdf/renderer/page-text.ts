import type { Document } from '@toeverything/pdf-viewer';

import type { PDFTextRun } from './types';

// The bundled PDFium exports its text interface alongside the bitmap API.
// Keep the extra bindings private to this worker. No PDF pointers, glyphs or
// raw page text are shared through the extension API.
type TextBindings = {
  FPDF_GetDocUserPermissions(doc: number): number;
  FPDFText_LoadPage(page: number): number;
  FPDFText_ClosePage(handle: number): void;
  FPDFText_CountChars(handle: number): number;
  FPDFText_GetUnicode(handle: number, index: number): number;
  FPDFText_GetTextObject(handle: number, index: number): number;
  FPDFTextObj_GetTextRenderMode(object: number): number;
  FPDFText_GetCharAngle(handle: number, index: number): number;
  FPDFText_HasUnicodeMapError(handle: number, index: number): number;
  FPDFText_GetCharBox(
    handle: number,
    index: number,
    left: number,
    right: number,
    bottom: number,
    top: number
  ): number;
};

const copyText = 1 << 4;
const precision = 100;
const maxChars = 16384;
const maxRuns = 1024;

/** Selectable horizontal text on one rendered page. Scans, rotated text and
 * restricted or very dense documents still use the ordinary bitmap viewer. */
export function pageText(doc: Document, pageNum: number): PDFTextRun[] {
  const { runtime } = doc;
  const engine = runtime.wasm as typeof runtime.wasm & Partial<TextBindings>;
  if (
    !Number.isInteger(pageNum) ||
    pageNum < 0 ||
    pageNum >= doc.pageCount() ||
    !engine.FPDF_GetDocUserPermissions ||
    !(engine.FPDF_GetDocUserPermissions(doc.pointer) & copyText) ||
    !engine.FPDFText_LoadPage ||
    !engine.FPDFText_ClosePage ||
    !engine.FPDFText_CountChars ||
    !engine.FPDFText_GetUnicode ||
    !engine.FPDFText_GetTextObject ||
    !engine.FPDFTextObj_GetTextRenderMode ||
    !engine.FPDFText_GetCharAngle ||
    !engine.FPDFText_HasUnicodeMapError ||
    !engine.FPDFText_GetCharBox
  )
    return [];
  const page = doc.page(pageNum);
  if (!page) return [];
  let handle = 0;
  let ptr = 0;
  try {
    if (page.rotation() !== 0) return [];
    const size = page.size();
    const width = Math.ceil(size.width);
    const height = Math.ceil(size.height);
    if (!(width > 0 && height > 0) || width > 100000 || height > 100000)
      return [];
    handle = engine.FPDFText_LoadPage(page.pointer);
    if (!handle) return [];
    const count = engine.FPDFText_CountChars(handle);
    if (count < 1 || count > maxChars) return [];
    // Four double values for GetCharBox and two ints for PageToDevice.
    ptr = runtime.malloc(40);
    if (!ptr) return [];
    const point = (x: number, y: number) => {
      const ok = runtime.pointFromPageToDevice(
        page.pointer,
        0,
        0,
        width * precision,
        height * precision,
        0,
        runtime.getValue(ptr + x, 'double'),
        runtime.getValue(ptr + y, 'double'),
        ptr + 32,
        ptr + 36
      );
      if (!ok) return;
      return {
        x: runtime.getValue(ptr + 32, 'i32') / precision,
        y: runtime.getValue(ptr + 36, 'i32') / precision,
      };
    };
    const runs: PDFTextRun[] = [];
    let line: PDFTextRun | undefined;
    let space = '';
    for (let i = 0; i < count; i++) {
      const code = engine.FPDFText_GetUnicode(handle, i);
      if (code === 32 || code === 9 || code === 160) {
        if (line) space = ' ';
        continue;
      }
      const object = engine.FPDFText_GetTextObject(handle, i);
      if (
        code < 32 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff) ||
        !object ||
        engine.FPDFText_HasUnicodeMapError(handle, i) !== 0 ||
        Math.abs(engine.FPDFText_GetCharAngle(handle, i)) > 0.01 ||
        ![0, 1, 2, 4, 5, 6].includes(
          engine.FPDFTextObj_GetTextRenderMode(object)
        ) ||
        !engine.FPDFText_GetCharBox(handle, i, ptr, ptr + 8, ptr + 16, ptr + 24)
      ) {
        line = undefined;
        continue;
      }
      const a = point(0, 24);
      const b = point(8, 16);
      if (!a || !b) {
        line = undefined;
        continue;
      }
      const w = b.x - a.x;
      const h = b.y - a.y;
      if (
        !(
          a.x >= 0 &&
          a.y >= 0 &&
          w > 0 &&
          h > 0 &&
          b.x <= width &&
          b.y <= height
        )
      ) {
        line = undefined;
        continue;
      }
      const character = String.fromCodePoint(code);
      const join =
        line &&
        a.y < line.y + line.height &&
        b.y > line.y &&
        a.x <= line.x + line.width + 2 * h &&
        b.x >= line.x - 2 * h;
      if (line && join) {
        const right = Math.max(line.x + line.width, b.x);
        const bottom = Math.max(line.y + line.height, b.y);
        line.x = Math.min(line.x, a.x);
        line.y = Math.min(line.y, a.y);
        line.width = right - line.x;
        line.height = bottom - line.y;
        line.text += space + character;
      } else {
        if (runs.length >= maxRuns) return [];
        line = { x: a.x, y: a.y, width: w, height: h, text: character };
        runs.push(line);
      }
      space = '';
    }
    return runs;
  } finally {
    if (ptr) runtime.free(ptr);
    if (handle) engine.FPDFText_ClosePage(handle);
    page.close();
  }
}
