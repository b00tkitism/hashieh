import { base64ToUint8Array } from '@affine/core/modules/workspace-engine/utils/base64';
import { describe, expect, it, vi } from 'vitest';

import {
  FILE_SAVER_CHUNK_SIZE,
  type FileSaverPlugin,
  saveBlobWithFileSaver,
} from './index';

vi.mock('@capacitor/core', () => ({
  registerPlugin: vi.fn(() => ({})),
}));

function createPlugin(overrides: Partial<FileSaverPlugin> = {}) {
  const appended: string[] = [];
  const plugin = {
    begin: vi.fn(async () => ({ id: 'staged' })),
    append: vi.fn(async ({ data }: { id: string; data: string }) => {
      appended.push(data);
    }),
    save: vi.fn(async () => ({ saved: true })),
    discard: vi.fn(async () => {}),
    ...overrides,
  } satisfies FileSaverPlugin;
  return { plugin, appended };
}

function decode(chunks: string[]) {
  const parts = chunks.map(base64ToUint8Array);
  const bytes = new Uint8Array(parts.reduce((size, p) => size + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

describe('saveBlobWithFileSaver', () => {
  it.each([
    {
      label: 'a multi-chunk blob with an explicit MIME type',
      bytes: new Uint8Array(FILE_SAVER_CHUNK_SIZE * 2 + 5).map(
        (_, i) => i % 251
      ),
      type: 'application/pdf',
      name: 'report.pdf',
      expectedMimeType: 'application/pdf',
      expectedChunks: 3,
    },
    {
      label: 'an empty blob with the default MIME type',
      bytes: new Uint8Array(0),
      type: undefined,
      name: 'empty',
      expectedMimeType: 'application/octet-stream',
      expectedChunks: 0,
    },
  ])(
    'stages and saves $label',
    async ({ bytes, type, name, expectedMimeType, expectedChunks }) => {
      const { plugin, appended } = createPlugin();

      const onProgress = vi.fn();
      const result = await saveBlobWithFileSaver(
        plugin,
        new Blob(bytes.length ? [bytes] : [], type ? { type } : undefined),
        name,
        { onProgress }
      );

      expect(result).toEqual({ saved: true });
      expect(onProgress).toHaveBeenCalledTimes(expectedChunks);
      if (expectedChunks) expect(onProgress).toHaveBeenLastCalledWith(1);

      expect(plugin.begin).toHaveBeenCalledWith({
        name,
        mimeType: expectedMimeType,
      });
      expect(plugin.append).toHaveBeenCalledTimes(expectedChunks);
      expect(appended).toHaveLength(expectedChunks);
      const decoded = decode(appended);
      expect(decoded).toHaveLength(bytes.length);
      expect(decoded.every((byte, i) => byte === bytes[i])).toBe(true);
      expect(plugin.save).toHaveBeenCalledWith({ id: 'staged' });
      expect(plugin.discard).not.toHaveBeenCalled();
    }
  );

  it.each([
    {
      stage: 'append' as const,
      errorMessage: 'disk full',
      expectSaveCalled: false,
    },
    {
      stage: 'save' as const,
      errorMessage: 'no activity',
      expectSaveCalled: true,
    },
  ])(
    'discards the staged file and rethrows when $stage fails',
    async ({ stage, errorMessage, expectSaveCalled }) => {
      const { plugin } = createPlugin({
        [stage]: vi.fn(async () => {
          throw new Error(errorMessage);
        }),
      });

      await expect(
        saveBlobWithFileSaver(plugin, new Blob(['data']), 'a.txt')
      ).rejects.toThrow(errorMessage);

      expect(plugin.discard).toHaveBeenCalledWith({ id: 'staged' });
      if (expectSaveCalled) {
        expect(plugin.save).toHaveBeenCalledWith({ id: 'staged' });
      } else {
        expect(plugin.save).not.toHaveBeenCalled();
      }
    }
  );

  it.each([
    ['empty', async () => new ArrayBuffer(0)],
    [
      'failing',
      async () => {
        throw new DOMException('Gone', 'NotFoundError');
      },
    ],
  ])('does not save a file that is gone (%s read)', async (_, arrayBuffer) => {
    const { plugin } = createPlugin();
    const blob = new Blob(['data']);
    blob.slice = () => Object.assign(new Blob(['data']), { arrayBuffer });

    await expect(
      saveBlobWithFileSaver(plugin, blob, 'a.txt')
    ).rejects.toMatchObject({ name: 'NotReadableError' });
    expect(plugin.save).not.toHaveBeenCalled();
    expect(plugin.discard).toHaveBeenCalledWith({ id: 'staged' });
  });

  it('reports that the user cancelled', async () => {
    const { plugin } = createPlugin({
      save: vi.fn(async () => ({ saved: false })),
    });

    await expect(
      saveBlobWithFileSaver(plugin, new Blob(['data']), 'a.txt')
    ).resolves.toEqual({ saved: false });
    expect(plugin.discard).not.toHaveBeenCalled();
  });

  const saveToFiles = 'com.apple.DocumentManagerUICore.SaveToFiles';
  const copy = 'com.apple.UIKit.activity.CopyToPasteboard';
  it.each([
    [{ saved: true, activity: saveToFiles }, true],
    // These complete without storing a file.
    [{ saved: true, activity: copy }, undefined],
    [{ saved: true, activity: '' }, undefined],
    [{ saved: false, activity: '' }, false],
    [{ saved: false, activity: copy }, false],
  ])('maps the share sheet result %o to saved: %s', async (result, saved) => {
    const { plugin } = createPlugin({ save: vi.fn(async () => result) });

    const outcome = await saveBlobWithFileSaver(
      plugin,
      new Blob(['data']),
      'a.txt'
    );
    expect(outcome).toEqual(saved === undefined ? undefined : { saved });
  });

  it.each([
    { saved: false, activity: saveToFiles },
    { saved: true, activity: saveToFiles },
    { saved: false, activity: copy },
  ])('rejects when the share sheet reports an error: %o', async result => {
    const { plugin } = createPlugin({
      save: vi.fn(async () => ({ ...result, error: 'Disk full' })),
    });

    await expect(
      saveBlobWithFileSaver(plugin, new Blob(['data']), 'a.txt')
    ).rejects.toThrow('Disk full');
  });

  it('stops before the dialog and discards the staged file when aborted', async () => {
    const controller = new AbortController();
    const { plugin } = createPlugin({
      append: vi.fn(async () => controller.abort()),
    });

    await expect(
      saveBlobWithFileSaver(
        plugin,
        new Blob([new Uint8Array(FILE_SAVER_CHUNK_SIZE + 1)]),
        'a.txt',
        { signal: controller.signal }
      )
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(plugin.append).toHaveBeenCalledTimes(1);
    expect(plugin.save).not.toHaveBeenCalled();
    expect(plugin.discard).toHaveBeenCalledWith({ id: 'staged' });
  });
});
