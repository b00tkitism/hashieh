import { lstat, readFile } from 'node:fs/promises';

// Check local files before allocating memory for them. The file may have
// changed during the read, so also check the bytes we actually received.
export async function readPackageFile(file: string, limit: number) {
  const info = await lstat(file);
  if (!info.isFile()) {
    throw new Error(`Expected a regular plugin file: ${file}`);
  }
  if (info.size > limit) {
    throw new Error(`Plugin resource too large: ${file}`);
  }
  const bytes = await readFile(file);
  if (bytes.length !== info.size) {
    throw new Error(`Plugin file changed while reading: ${file}`);
  }
  return bytes;
}
