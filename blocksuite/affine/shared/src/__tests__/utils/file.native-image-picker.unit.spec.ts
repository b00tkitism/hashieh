import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getImageFilesFromLocal,
  openDirectory,
  openFilesWith,
  registerNativeImageFilesPicker,
} from '../../utils';

describe('getImageFilesFromLocal', () => {
  beforeEach(() => {
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(
      function (this: HTMLInputElement) {
        this.dispatchEvent(new Event('cancel'));
      }
    );
  });

  afterEach(() => {
    document
      .querySelectorAll('.affine-upload-input')
      .forEach(input => input.remove());
    registerNativeImageFilesPicker(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does not open a file picker when its signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      openFilesWith('Any', true, { signal: controller.signal })
    ).rejects.toBe(controller.signal.reason);
    expect(HTMLInputElement.prototype.click).not.toHaveBeenCalled();
  });

  it('activating the hidden file input does not trigger document click-away cancellation', async () => {
    vi.mocked(HTMLInputElement.prototype.click).mockRestore();
    const controller = new AbortController();
    const clickAway = () => controller.abort();
    document.addEventListener('click', clickAway);
    const picking = openFilesWith('Any', true, {
      fileSystemAccess: false,
      signal: controller.signal,
    }).catch(error => error);
    try {
      expect(controller.signal.aborted).toBe(false);
      expect(document.querySelector('.affine-upload-input')).not.toBeNull();
    } finally {
      controller.abort();
      document.removeEventListener('click', clickAway);
      await picking;
    }
  });

  it('aborting a fallback file picker removes its input and rejects late events', async () => {
    vi.mocked(HTMLInputElement.prototype.click).mockImplementation(() => {});
    const controller = new AbortController();
    const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
    const picking = openFilesWith('Any', true, {
      fileSystemAccess: false,
      signal: controller.signal,
    });
    const result = picking.then(
      value => ({ value }),
      error => ({ error })
    );
    const input = document.querySelector<HTMLInputElement>(
      '.affine-upload-input'
    )!;
    controller.abort();
    expect(input.isConnected).toBe(false);
    Object.defineProperty(input, 'files', {
      value: [new File(['late'], 'late.txt')],
    });
    input.dispatchEvent(new Event('change'));
    expect(await result).toEqual({ error: controller.signal.reason });
    expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('a late native file-picker response cannot start reading files after cancellation', async () => {
    const handles = Promise.withResolvers<{ getFile: () => Promise<File> }[]>();
    const getFile = vi.fn(async () => new File(['secret'], 'secret.txt'));
    vi.stubGlobal(
      'showOpenFilePicker',
      vi.fn(() => handles.promise)
    );
    const controller = new AbortController();
    const picking = openFilesWith('Any', true, { signal: controller.signal });
    const result = picking.then(
      value => ({ value }),
      error => ({ error })
    );
    controller.abort();
    handles.resolve([{ getFile }]);
    expect(await result).toEqual({ error: controller.signal.reason });
    expect(getFile).not.toHaveBeenCalled();
  });

  it('file retrieval cancellation rejects without logging the rejected native error', async () => {
    const file = Promise.withResolvers<File>();
    const getFile = vi.fn(() => file.promise);
    vi.stubGlobal(
      'showOpenFilePicker',
      vi.fn(async () => [{ getFile }])
    );
    const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new AbortController();
    const picking = openFilesWith('Any', true, { signal: controller.signal });
    const result = picking.then(
      value => ({ value }),
      error => ({ error })
    );
    await vi.waitFor(() => expect(getFile).toHaveBeenCalledOnce());
    controller.abort();
    file.reject(new Error('private native diagnostic'));
    expect(await result).toEqual({ error: controller.signal.reason });
    expect(logger).not.toHaveBeenCalled();
  });

  it('prefers the registered native image picker when available', async () => {
    const file = new File(['picked-image'], 'picked.png', {
      type: 'image/png',
      lastModified: 123,
    });
    const nativePicker = vi.fn(async () => [file]);
    registerNativeImageFilesPicker(nativePicker);

    const files = await getImageFilesFromLocal();

    expect(nativePicker).toHaveBeenCalledTimes(1);
    expect(files).toEqual([file]);
    expect(HTMLInputElement.prototype.click).not.toHaveBeenCalled();
  });

  it('falls back to the standard picker when the native picker rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const nativePicker = vi.fn(async () => {
      throw new Error('Native picker failed');
    });
    registerNativeImageFilesPicker(nativePicker);

    const files = await getImageFilesFromLocal();

    expect(nativePicker).toHaveBeenCalledTimes(1);
    expect(files).toEqual([]);
    expect(HTMLInputElement.prototype.click).toHaveBeenCalledTimes(1);
    expect(document.querySelector('.affine-upload-input')).toBeNull();
  });

  it('uses the File System Access API when available', async () => {
    const file = new File(['text'], 'note.md');
    const picker = vi.fn(async () => [{ getFile: async () => file }]);
    vi.stubGlobal('showOpenFilePicker', picker);
    expect(await openFilesWith('Markdown', false)).toEqual([file]);
    expect(picker).toHaveBeenCalledWith({
      multiple: false,
      types: [
        {
          description: 'Markdown',
          accept: { 'text/markdown': ['.md', '.markdown'] },
        },
      ],
    });
    expect(HTMLInputElement.prototype.click).not.toHaveBeenCalled();
  });

  it('ordinary native cancellation is silent and leaves no pending abort listener', async () => {
    const controller = new AbortController();
    const cleanup = vi.spyOn(controller.signal, 'removeEventListener');
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'showOpenFilePicker',
      vi.fn().mockRejectedValue(new DOMException('cancelled', 'AbortError'))
    );
    expect(
      await openFilesWith('Any', true, { signal: controller.signal })
    ).toBeNull();
    expect(warning).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('native picker failures do not print private file paths', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal(
      'showOpenFilePicker',
      vi.fn().mockRejectedValue(new Error('private file path'))
    );
    expect(await openFilesWith()).toBeNull();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      'File selection could not be completed.'
    );
    expect(error).not.toHaveBeenCalled();
  });

  it('a completed fallback picker removes its abort listener before later cancellation', async () => {
    const controller = new AbortController();
    const cleanup = vi.spyOn(controller.signal, 'removeEventListener');
    const file = new File(['selected'], 'selected.txt');
    vi.mocked(HTMLInputElement.prototype.click).mockImplementationOnce(
      function (this: HTMLInputElement) {
        Object.defineProperty(this, 'files', { value: [file] });
        this.dispatchEvent(new Event('change'));
      }
    );
    const result = await openFilesWith('Any', true, {
      fileSystemAccess: false,
      signal: controller.signal,
    });
    controller.abort();
    expect(result).toEqual([file]);
    expect(cleanup).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(document.querySelector('.affine-upload-input')).toBeNull();
  });

  it('returns selected files and removes the fallback input after change', async () => {
    const file = new File(['text'], 'note.md');
    vi.mocked(HTMLInputElement.prototype.click).mockImplementation(
      function (this: HTMLInputElement) {
        expect(this.isConnected).toBe(true);
        expect(this.accept).toBe('text/markdown');
        expect(this.multiple).toBe(true);
        Object.defineProperty(this, 'files', { value: [file] });
        this.dispatchEvent(new Event('change'));
      }
    );
    expect(
      await openFilesWith('Markdown', true, { fileSystemAccess: false })
    ).toEqual([file]);
    expect(document.querySelector('.affine-upload-input')).toBeNull();
  });

  it('cleans up a cancelled directory input and a failed file activation', async () => {
    vi.mocked(HTMLInputElement.prototype.click).mockImplementationOnce(
      function (this: HTMLInputElement) {
        expect(this.hasAttribute('webkitdirectory')).toBe(true);
        this.dispatchEvent(new Event('cancel'));
      }
    );
    expect(await openDirectory({ fileSystemAccess: false })).toBeNull();
    expect(document.querySelector('.affine-upload-input')).toBeNull();
    vi.mocked(HTMLInputElement.prototype.click).mockImplementationOnce(() => {
      throw new Error('activation failed');
    });
    await expect(
      openFilesWith('Any', false, { fileSystemAccess: false })
    ).rejects.toThrow('activation failed');
    expect(document.querySelector('.affine-upload-input')).toBeNull();
  });
});
