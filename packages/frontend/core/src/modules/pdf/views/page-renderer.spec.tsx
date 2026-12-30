/**
 * @vitest-environment happy-dom
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { LiveData } from '@toeverything/infra';
import { useEffect } from 'react';
import { of } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import type { PDF } from '../entities/pdf';
import { PDFPageRenderer } from './page-renderer';

const calls = vi.hoisted(() => ({
  overlays: 0,
  slot: [] as Record<string, unknown>[],
}));

vi.mock('@affine-ext/host', () => ({
  usePluginSlot: () => true,
  PluginSlot: (props: Record<string, unknown>) => {
    calls.slot.push(props);
    useEffect(() => {
      calls.overlays++;
    }, []);
    return <div data-testid="overlay" />;
  },
}));
vi.mock('@affine/component', () => ({
  observeIntersection: (
    _: Element,
    callback: (entry: { isIntersecting: boolean }) => void
  ) => callback({ isIntersecting: true }),
}));
vi.mock('@affine/i18n', () => ({
  useI18n: () => ({ 'com.affine.plugins.pdf.page': () => 'PDF page' }),
}));
vi.mock('../cache/bitmap-cache', () => ({
  cacheBitmap: async () => {},
  getReusableBitmap: async () => undefined,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test('a plugin overlay stays while a resized page is drawn again', async () => {
  // happy-dom cannot draw.
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  const images: LiveData<ImageBitmap | null>[] = [];
  const pdf = {
    id: 'blob',
    renderer: {
      ob$: () =>
        of([{ x: 5, y: 10, width: 70, height: 15, text: 'Selected text' }]),
    },
    page: () => {
      const bitmap$ = new LiveData<ImageBitmap | null>(null);
      images.push(bitmap$);
      return {
        page: { bitmap$, error$: new LiveData(null), render: () => {} },
        release: () => {},
      };
    },
  } as unknown as PDF;
  const size = { width: 100, height: 200 };
  const page = (width: number) => (
    <PDFPageRenderer
      pdf={pdf}
      pageNum={3}
      actualSize={size}
      maxSize={size}
      viewportInfo={{ width, height: 0 }}
      resize={({ width }) => ({ width, height: width * 2, aspectRatio: 0.5 })}
      scale={1}
    />
  );
  const draw = () =>
    act(async () => {
      images.at(-1)?.next({ width: 1, height: 1 } as ImageBitmap);
    });

  const view = render(page(100));
  await waitFor(() => expect(images).toHaveLength(1));
  // Nothing to mark before the page is drawn.
  expect(view.queryByTestId('overlay')).toBeNull();
  await draw();
  const overlay = view.getByTestId('overlay');
  const text = view.getByRole('document', { name: 'PDF page 4' });
  expect(text.textContent).toBe('Selected text');
  expect(
    view.container.querySelector('[data-affine-pdf-annotations="3"]')
  ).toBeTruthy();

  view.rerender(page(150));
  await waitFor(() => expect(images).toHaveLength(2));
  expect(view.getByTestId('overlay')).toBe(overlay);
  await draw();
  expect(view.getByTestId('overlay')).toBe(overlay);
  expect(calls.overlays).toBe(1);
  expect(calls.slot.at(-1)).toMatchObject({
    id: 'viewer.pdf.overlay',
    page: 3,
    transform: [1.5, 0, 0, 1.5, 0, 0],
  });
});
