import { getAssetName } from '@blocksuite/affine/store';
import { inflateSync, Zip, ZipDeflate } from 'fflate';

import { abortable } from './lifetime';
import {
  invalidArchive,
  largeTransfer,
  maxBytes,
  maxEntry,
  maxFiles,
  maxNotes,
} from './native-transfer-types';

const maxEntries = maxFiles + maxNotes + 32;
const tick = (signal: AbortSignal) =>
  abortable(signal, new Promise<void>(finish => setTimeout(finish, 0)));

// Validate the same CRC stored by the native archive writer. A damaged
// snapshot must fail before any note is created, even if it is valid JSON.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let word = i;
  for (let bit = 0; bit < 8; bit++)
    word = word & 1 ? (word >>> 1) ^ 0xedb88320 : word >>> 1;
  return word;
});
const chunkSize = 512 * 1024;
async function checksum(bytes: Uint8Array, signal: AbortSignal) {
  let crc = -1;
  for (let at = 0; at < bytes.length; at += chunkSize) {
    if (at) await tick(signal);
    const end = Math.min(at + chunkSize, bytes.length);
    for (let i = at; i < end; i++)
      crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
  }
  return (crc ^ -1) >>> 0;
}

/** Read the bounded, single-volume ZIP subset written by AFFiNE. Never
 * create a file on disk. Check the directory and limit decompression before
 * passing snapshots to the app's converters. */
export async function archiveEntries(file: Blob, signal: AbortSignal) {
  if (file.size > maxBytes) throw largeTransfer();
  const buffer = await abortable(signal, file.arrayBuffer());
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  const int = (offset: number) => view.getUint32(offset, true);
  const short = (offset: number) => view.getUint16(offset, true);
  const text = new TextDecoder('utf-8', { fatal: true });
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  try {
    let end = bytes.length - 22;
    const floor = Math.max(0, end - 65535);
    while (
      end >= floor &&
      (int(end) !== 0x06054b50 || end + 22 + short(end + 20) !== bytes.length)
    )
      end--;
    if (end < floor || int(end + 4) !== 0 || short(end + 8) !== short(end + 10))
      throw invalidArchive();
    const count = short(end + 10);
    if (count > maxEntries) throw largeTransfer();
    let offset = int(end + 16);
    const start = offset;
    if (!count || offset + int(end + 12) !== end) throw invalidArchive();
    let total = 0;
    for (let i = 0; i < count; i++) {
      await tick(signal);
      signal.throwIfAborted();
      if (
        offset + 46 > end ||
        int(offset) !== 0x02014b50 ||
        short(offset + 8) & 1
      )
        throw invalidArchive();
      const method = short(offset + 10);
      const crc = int(offset + 16);
      const compressed = int(offset + 20);
      const size = int(offset + 24);
      const length = short(offset + 28);
      const local = int(offset + 42);
      total += size;
      if (total > maxBytes || size > maxEntry || length > 1024)
        throw largeTransfer();
      const name = text.decode(
        bytes.subarray(offset + 46, offset + 46 + length)
      );
      if (
        !name ||
        entries.has(name) ||
        /[\p{Cc}\\]/u.test(name) ||
        name.startsWith('/') ||
        name.split('/').some(part => part === '.' || part === '..')
      )
        throw invalidArchive();
      if (
        local + 30 > start ||
        int(local) !== 0x04034b50 ||
        short(local + 8) !== method ||
        short(local + 26) !== length ||
        short(local + 6) & 1 ||
        text.decode(bytes.subarray(local + 30, local + 30 + length)) !== name
      )
        throw invalidArchive();
      const begin = local + 30 + length + short(local + 28);
      if (begin + compressed > start) throw invalidArchive();
      const packed = bytes.subarray(begin, begin + compressed);
      if (method !== 0 && method !== 8) throw invalidArchive();
      const decoded =
        method === 0
          ? packed
          : inflateSync(packed, { out: new Uint8Array(size + 1) });
      if (decoded.length !== size || (await checksum(decoded, signal)) !== crc)
        throw invalidArchive();
      entries.set(name, Uint8Array.from(decoded));
      offset += 46 + length + short(offset + 30) + short(offset + 32);
    }
    if (offset !== end) throw invalidArchive();
    return entries;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && 'code' in error && error.code === 'limit')
      throw error;
    throw invalidArchive();
  }
}

export async function writeArchive(
  snapshot: string,
  files: Map<string, Blob>,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const text = new TextEncoder();
  const page = text.encode(snapshot);
  const types: Record<string, string> = {};
  let size = page.length;
  for (const [id, file] of files) {
    if (file.type.length > 256) throw largeTransfer();
    types[id] = file.type;
    size += file.size;
  }
  const manifest = files.size ? text.encode(JSON.stringify(types)) : undefined;
  size += manifest?.length ?? 0;
  if (size > maxBytes || page.length > maxEntry || files.size > maxFiles)
    throw largeTransfer();
  // Same codec and paths as the native AFFiNE writer. Hold each emitted
  // chunk once, so a large set of files doesn't copy its entire prefix
  // anew on every push. Bounded pushes give cancellation a turn too.
  const chunks: Uint8Array[] = [];
  let packed = 0;
  let completed = false;
  const zip = new Zip((error, chunk, final) => {
    if (error) throw invalidArchive();
    packed += chunk.length;
    if (packed > maxBytes) throw largeTransfer();
    chunks.push(chunk);
    completed = final;
  });
  const put = async (name: string, bytes: Uint8Array) => {
    if (bytes.length > maxEntry) throw largeTransfer();
    const entry = new ZipDeflate(name);
    zip.add(entry);
    let at = 0;
    do {
      await tick(signal);
      const end = Math.min(at + chunkSize, bytes.length);
      entry.push(bytes.subarray(at, end), end === bytes.length);
      at = end;
    } while (at < bytes.length);
  };
  await put('page.snapshot.json', page);
  for (const [id, file] of files) {
    const name = getAssetName(files, id);
    const extension = name.startsWith(id + '.')
      ? name.slice(id.length + 1)
      : '';
    const safe = /^[A-Za-z0-9]{1,16}$/.test(extension) ? extension : 'bin';
    await put(
      'assets/' + id + '.' + safe,
      new Uint8Array(await abortable(signal, file.arrayBuffer()))
    );
  }
  if (manifest) await put('asset-types.json', manifest);
  signal.throwIfAborted();
  zip.end();
  if (!completed) throw invalidArchive();
  const output = new Uint8Array(packed);
  let at = 0;
  for (const chunk of chunks) {
    output.set(chunk, at);
    at += chunk.length;
  }
  return new Blob([output], { type: 'application/zip' });
}
