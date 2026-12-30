import type { Document } from '@toeverything/pdf-viewer';
import { expect, test, vi } from 'vitest';

import { pageText } from './page-text';

function documentWithText(text: string) {
  const values = new Map<number, number>();
  const page = {
    pointer: 103,
    size: () => ({ width: 480, height: 640 }),
    rotation: () => 0,
    close: vi.fn(),
  };
  const wasm = {
    FPDF_GetDocUserPermissions: () => 16,
    FPDFText_LoadPage: vi.fn(() => 107),
    FPDFText_ClosePage: vi.fn(),
    FPDFText_CountChars: () => text.length,
    FPDFText_GetUnicode: (_: number, i: number) => text.charCodeAt(i),
    FPDFText_GetTextObject: (_: number, i: number) => 11 + i,
    FPDFTextObj_GetTextRenderMode: (_: number) => 0,
    FPDFText_GetCharAngle: () => 0,
    FPDFText_HasUnicodeMapError: () => 0,
    FPDFText_GetCharBox: (
      _: number,
      i: number,
      left: number,
      right: number,
      bottom: number,
      top: number
    ) => {
      values.set(left, 40 + i * 10);
      values.set(right, 48 + i * 10);
      values.set(bottom, 518);
      values.set(top, 533);
      return 1;
    },
  };
  const runtime = {
    wasm,
    malloc: vi.fn(() => 211),
    free: vi.fn(),
    pointFromPageToDevice: (...args: number[]) => {
      const [, , , width, height, , x, y, right, bottom] = args;
      values.set(right, (x * width) / 480);
      values.set(bottom, ((640 - y) * height) / 640);
      return 1;
    },
    getValue: (ptr: number) => values.get(ptr),
  };
  const open = vi.fn(() => page);
  const doc = {
    pointer: 102,
    page: open,
    runtime,
    pageCount: () => 1,
  } as unknown as Document;
  return { doc, page, open, runtime, wasm };
}

test('text layout converts PDF coordinates to the overlay origin and closes all text resources', () => {
  const { doc, page, runtime, wasm } = documentWithText('One two\nAB');
  expect(pageText(doc, 0)).toEqual([
    { x: 40, y: 107, width: 68, height: 15, text: 'One two' },
    { x: 120, y: 107, width: 18, height: 15, text: 'AB' },
  ]);
  expect(wasm.FPDFText_LoadPage).toHaveBeenCalledWith(page.pointer);
  expect(wasm.FPDFText_ClosePage).toHaveBeenCalledWith(107);
  expect(runtime.malloc).toHaveBeenCalledWith(40);
  expect(runtime.free).toHaveBeenCalledWith(211);
  expect(page.close).toHaveBeenCalledOnce();
});

test('out-of-range pages and files that disallow text copying never load text', () => {
  const { doc, open, wasm } = documentWithText('Restricted');
  expect(pageText(doc, 1)).toEqual([]);
  expect(pageText(doc, -1)).toEqual([]);
  expect(pageText(doc, 0.5)).toEqual([]);
  wasm.FPDF_GetDocUserPermissions = () => 8;
  expect(pageText(doc, 0)).toEqual([]);
  expect(open).not.toHaveBeenCalled();
  expect(wasm.FPDFText_LoadPage).not.toHaveBeenCalled();
});

test('scans, dense pages, angled or unmappable glyphs and failed conversion use the bitmap fallback', () => {
  for (const reason of [
    'scan',
    'dense',
    'rotation',
    'angle',
    'unicode',
    'conversion',
    'memory',
  ]) {
    const { doc, page, runtime, wasm } = documentWithText('Test');
    if (reason === 'scan') wasm.FPDFText_CountChars = () => 0;
    if (reason === 'dense') wasm.FPDFText_CountChars = () => 16385;
    if (reason === 'rotation') page.rotation = () => 90;
    if (reason === 'angle') wasm.FPDFText_GetCharAngle = () => Math.PI / 2;
    if (reason === 'unicode') wasm.FPDFText_HasUnicodeMapError = () => 1;
    if (reason === 'conversion') runtime.pointFromPageToDevice = () => 0;
    if (reason === 'memory') runtime.malloc.mockReturnValue(0);
    expect(pageText(doc, 0), reason).toEqual([]);
    expect(page.close).toHaveBeenCalledOnce();
    expect(wasm.FPDFText_ClosePage).toHaveBeenCalledTimes(
      reason === 'rotation' ? 0 : 1
    );
  }
});

test('invisible and clipping-only text never becomes selectable', () => {
  const { doc, wasm } = documentWithText('ABCD');
  wasm.FPDFTextObj_GetTextRenderMode = object => [0, 3, 7, 0][object - 11];
  expect(pageText(doc, 0).map(line => line.text)).toEqual(['A', 'D']);
});

test('failing text bindings release the page and buffer even when no lines can be returned', () => {
  const { doc, page, runtime, wasm } = documentWithText('Test');
  wasm.FPDFText_GetUnicode = () => {
    throw new Error('Bad text');
  };
  expect(() => pageText(doc, 0)).toThrow('Bad text');
  expect(wasm.FPDFText_ClosePage).toHaveBeenCalledOnce();
  expect(runtime.free).toHaveBeenCalledWith(211);
  expect(page.close).toHaveBeenCalledOnce();
});
