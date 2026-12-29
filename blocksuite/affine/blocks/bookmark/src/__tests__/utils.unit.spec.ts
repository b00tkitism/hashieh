import type { LinkPreviewData } from '@blocksuite/affine-model';
import { describe, expect, it, vi } from 'vitest';

import { bookmarkPreview, emptyPreview } from '../utils.js';

function setup(readonly = false) {
  const page = { url: 'https://example.test/first', readonly };
  const write = vi.fn();
  const local = vi.fn();
  const status = vi.fn();
  const query = vi.fn((_url: string, _signal: AbortSignal) =>
    Promise.resolve<Partial<LinkPreviewData>>({ title: 'Second' })
  );
  const first = Promise.withResolvers<Partial<LinkPreviewData>>();
  query.mockImplementationOnce(() => first.promise);
  const preview = bookmarkPreview({
    url: () => page.url,
    readonly: () => page.readonly,
    query,
    write,
    local,
    status,
  });
  return { page, first, query, preview, write, local, status };
}

describe('native bookmark previews', () => {
  it('only writes the latest source when a slow response completes after retargeting', async () => {
    const { page, first, query, preview, write, status } = setup();
    const previous = preview.refresh();
    page.url = 'https://example.test/second';
    await preview.refresh();
    expect(query.mock.calls[0][1].aborted).toBe(true);
    first.resolve({
      title: 'Old title',
      icon: 'icon',
      description: 'Old text',
    });
    await previous;
    expect(write).toHaveBeenCalledExactlyOnceWith({
      ...emptyPreview,
      title: 'Second',
    });
    expect(status).toHaveBeenLastCalledWith(false, false);
  });

  it('rejects a stale result even before the URL change observer runs', async () => {
    const { page, first, preview, write } = setup();
    const previous = preview.refresh();
    page.url = 'https://example.test/second';
    first.resolve({ title: 'First' });
    await previous;
    expect(write).not.toHaveBeenCalled();
  });

  it('clears local results on retargeting and keeps readonly data out of the store', async () => {
    const { first, preview, write, local, page } = setup(true);
    const previous = preview.refresh();
    first.resolve({ title: 'First' });
    await previous;
    expect(local).toHaveBeenLastCalledWith({ ...emptyPreview, title: 'First' });
    page.url = 'https://example.test/second';
    const current = preview.refresh();
    expect(local).toHaveBeenLastCalledWith(emptyPreview);
    await current;
    expect(local).toHaveBeenLastCalledWith({
      ...emptyPreview,
      title: 'Second',
    });
    expect(write).not.toHaveBeenCalled();
  });

  it('honors read-only mode on return and discards results after disconnect', async () => {
    const { first, preview, write, local, page } = setup();
    const previous = preview.refresh();
    page.readonly = true;
    first.resolve({ title: 'First' });
    await previous;
    expect(local).toHaveBeenLastCalledWith({ ...emptyPreview, title: 'First' });
    const current = preview.refresh();
    preview.clear();
    await current;
    expect(local).toHaveBeenLastCalledWith(emptyPreview);
    expect(write).not.toHaveBeenCalled();
  });

  it('superseded failures do not end loading or replace the active request with an error', async () => {
    const { first, preview, write, status, query } = setup();
    const previous = preview.refresh();
    const next = Promise.withResolvers<Partial<LinkPreviewData>>();
    query.mockImplementationOnce(() => next.promise);
    const current = preview.refresh();
    first.reject(new Error('Stopped'));
    await previous;
    expect(status).toHaveBeenLastCalledWith(true, false);
    next.resolve({ title: 'Current' });
    await current;
    expect(status).toHaveBeenLastCalledWith(false, false);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
