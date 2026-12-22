/**
 * @vitest-environment happy-dom
 */
import { afterEach, expect, test, vi } from 'vitest';

import { ImagePreviewGrid } from './image-preview-grid';

vi.unstubAllGlobals();
customElements.define('draft-image-preview-test', ImagePreviewGrid);

const grids = new Set<ImagePreviewGrid>();
const file = (contents: string) =>
  new File([contents], 'same.png', { type: 'image/png', lastModified: 1 });

async function setup(images: File[]) {
  const create = vi
    .spyOn(URL, 'createObjectURL')
    .mockImplementation(() => `blob:fixture-${crypto.randomUUID()}`);
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const grid = new ImagePreviewGrid();
  grids.add(grid);
  grid.images = images;
  document.body.append(grid);
  await grid.updateComplete;
  return { grid, create, revoke };
}

afterEach(() => {
  for (const grid of grids) grid.remove();
  grids.clear();
  vi.restoreAllMocks();
});

test('equal filename, size and timestamp keep distinct image previews', async () => {
  const first = file('first');
  const other = file('other');
  const { grid, create } = await setup([first, other]);
  expect(create).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenNthCalledWith(1, first);
  expect(create).toHaveBeenNthCalledWith(2, other);
  expect(grid.shadowRoot?.querySelectorAll('img')).toHaveLength(2);
});

test('rerenders do not retain removed files or revoke an image still used twice', async () => {
  const first = file('first');
  const other = file('other');
  const { grid, create, revoke } = await setup([first, first, other]);
  for (let count = 0; count < 10; count++) {
    grid.requestUpdate();
    await grid.updateComplete;
  }
  expect(create).toHaveBeenCalledTimes(2);
  grid.images = [first];
  await grid.updateComplete;
  expect(revoke).toHaveBeenCalledTimes(1);
  expect(revoke).toHaveBeenCalledWith(create.mock.results[1].value);
  grid.images = [];
  await grid.updateComplete;
  expect(revoke).toHaveBeenCalledTimes(2);
  grid.remove();
  expect(revoke).toHaveBeenCalledTimes(2);
});

test('disconnect releases URLs and reconnect recreates only current previews', async () => {
  const { grid, create, revoke } = await setup([file('first')]);
  grid.remove();
  expect(revoke).toHaveBeenCalledOnce();
  document.body.append(grid);
  await grid.updateComplete;
  expect(create).toHaveBeenCalledTimes(2);
  expect(grid.shadowRoot?.querySelector('img')?.src).toBe(
    create.mock.results[1].value
  );
});

test('a queued update cannot allocate URLs after disconnection', async () => {
  const { grid, create, revoke } = await setup([file('first')]);
  grid.images = [file('other')];
  grid.remove();
  await grid.updateComplete;
  expect(revoke).toHaveBeenCalledOnce();
  expect(create).toHaveBeenCalledOnce();
  document.body.append(grid);
  await grid.updateComplete;
  expect(create).toHaveBeenCalledTimes(2);
});

test('image removal is a labeled native button and does not allocate another URL', async () => {
  const { grid, create } = await setup([file('first')]);
  const remove = vi.fn();
  grid.onImageRemove = remove;
  await grid.updateComplete;
  const button = grid.shadowRoot?.querySelector('button');
  expect(button?.getAttribute('aria-label')).toBe('Remove image: same.png');
  expect(button?.type).toBe('button');
  button!.click();
  expect(remove).toHaveBeenCalledWith(0);
  expect(create).toHaveBeenCalledOnce();
});
