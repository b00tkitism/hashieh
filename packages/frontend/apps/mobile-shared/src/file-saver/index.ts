import { uint8ArrayToBase64 } from '@affine/core/modules/workspace-engine/utils/base64';
import { registerPlugin } from '@capacitor/core';

/**
 * Saves files through the platform UI: the share sheet on iOS (which offers
 * "Save to Files") and the system "Save as" dialog on Android. The file is
 * staged in chunks so a large attachment never crosses the bridge as a
 * single string.
 */
export interface FileSaverPlugin {
  /** Creates an empty staged file and returns its id. */
  begin(options: { name: string; mimeType: string }): Promise<{ id: string }>;
  /** Appends a base64-encoded chunk to the staged file. */
  append(options: { id: string; data: string }): Promise<void>;
  /**
   * Shows the platform UI for the staged file and deletes it afterwards.
   * `saved` is false when the user dismissed the UI. iOS also names the chosen
   * activity, because Copy or Print complete too without storing a file, and
   * describes the error if the activity failed.
   */
  save(options: {
    id: string;
  }): Promise<{ saved: boolean; activity?: string; error?: string }>;
  /** Deletes a staged file that will not be saved. Unknown ids are ignored. */
  discard(options: { id: string }): Promise<void>;
}

// 2 MiB of bytes per bridge call (about 2.7 MB of base64).
export const FILE_SAVER_CHUNK_SIZE = 2 * 1024 * 1024;

// The share sheet's "Save to Files". UIKit has no public constant for it.
const SAVE_TO_FILES = 'com.apple.DocumentManagerUICore.SaveToFiles';

export const FileSaver = registerPlugin<FileSaverPlugin>('FileSaver');

export async function saveBlobWithFileSaver(
  plugin: FileSaverPlugin,
  blob: Blob,
  name: string,
  {
    signal,
    onProgress,
  }: { signal?: AbortSignal; onProgress?: (done: number) => void } = {}
): Promise<{ saved: boolean } | void> {
  signal?.throwIfAborted();
  const { id } = await plugin.begin({
    name,
    mimeType: blob.type || 'application/octet-stream',
  });

  try {
    for (let offset = 0; offset < blob.size; offset += FILE_SAVER_CHUNK_SIZE) {
      const chunk = blob.slice(offset, offset + FILE_SAVER_CHUNK_SIZE);
      // A picked file that was deleted since rejects in WebKit, but Chromium
      // reads nothing and reports no error.
      const buffer = await chunk.arrayBuffer().catch(() => undefined);
      if (buffer?.byteLength !== chunk.size) {
        throw new DOMException('The file is gone', 'NotReadableError');
      }
      const data = await uint8ArrayToBase64(new Uint8Array(buffer));
      signal?.throwIfAborted();
      await plugin.append({ id, data });
      signal?.throwIfAborted();
      onProgress?.(Math.min(1, (offset + FILE_SAVER_CHUNK_SIZE) / blob.size));
    }
    signal?.throwIfAborted();
    const { saved, activity, error } = await plugin.save({ id });
    if (error) {
      throw new Error(error);
    }
    // Callers may delete the original after `saved`, so only claim what is
    // certain.
    const stored = activity === undefined || activity === SAVE_TO_FILES;
    return saved && !stored ? undefined : { saved };
  } catch (error) {
    // The native side deletes the file once `save` settles; this covers
    // the calls that never got that far.
    await plugin.discard({ id }).catch(console.error);
    throw error;
  }
}
