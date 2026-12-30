/**
 * @vitest-environment happy-dom
 */
import { afterEach, expect, test, vi } from 'vitest';

import { readBlobAsURL } from './image';

afterEach(() => vi.restoreAllMocks());

test('cancelling image preparation aborts the underlying reader and removes its handlers', async () => {
  const readers: FileReader[] = [];
  vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(
    function (this: FileReader) {
      readers.push(this);
    }
  );
  const abort = vi.spyOn(FileReader.prototype, 'abort');
  const controller = new AbortController();
  const reading = readBlobAsURL(new Blob(['image']), controller.signal);
  const rejected = expect(reading).rejects.toMatchObject({
    name: 'AbortError',
  });
  controller.abort();
  await rejected;
  expect(abort).toHaveBeenCalledOnce();
  expect(readers[0].onload).toBeNull();
  expect(readers[0].onerror).toBeNull();
  expect(readers[0].onabort).toBeNull();
});

test('a pre-aborted preparation does not start a reader', async () => {
  const read = vi.spyOn(FileReader.prototype, 'readAsDataURL');
  const controller = new AbortController();
  controller.abort();
  await expect(
    readBlobAsURL(new Blob(['image']), controller.signal)
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(read).not.toHaveBeenCalled();
});

test('completed readers release their abort listener without changing the result', async () => {
  const controller = new AbortController();
  const abort = vi.spyOn(FileReader.prototype, 'abort');
  const remove = vi.spyOn(controller.signal, 'removeEventListener');
  expect(
    await readBlobAsURL(
      new Blob(['image'], { type: 'image/png' }),
      controller.signal
    )
  ).toBe('data:image/png;base64,aW1hZ2U=');
  expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  controller.abort();
  expect(abort).not.toHaveBeenCalled();
});
