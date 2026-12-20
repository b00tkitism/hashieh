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
    registerNativeImageFilesPicker(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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
