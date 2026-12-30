import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';

/** The operator file is deliberately outside the runtime config system.
 * Read a fresh, bounded snapshot every time. Never log validation input. */
export async function readPrivateSource(
  path: string,
  fileBytes: number
): Promise<unknown> {
  try {
    if (
      !isAbsolute(path) ||
      resolve(path) !== path ||
      (await realpath(path)) !== path ||
      path.startsWith(resolve(env.projectRoot, 'static') + sep) ||
      !process.getuid ||
      !constants.O_NOFOLLOW
    )
      return;
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const meta = await file.stat();
      if (
        !meta.isFile() ||
        meta.nlink !== 1 ||
        (meta.uid !== 0 && meta.uid !== process.getuid()) ||
        (meta.mode & 0o077) !== 0 ||
        meta.size < 1 ||
        meta.size > fileBytes
      )
        return;
      const buffer = Buffer.alloc(meta.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== meta.size) return;
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(
          buffer.subarray(0, bytesRead)
        )
      );
    } finally {
      await file.close();
    }
  } catch {
    // Do not surface filesystem locations, payloads, profiles or keys.
  }
  return undefined;
}
