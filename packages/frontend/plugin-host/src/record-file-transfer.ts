import {
  fileParts,
  filePartSize,
  type FileResult,
  type FileTask,
  partBytes,
} from '@affine/realtime/record-files';

import { unavailable } from './access-session';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import { digest } from './resource';

type ValidResult = Exclude<FileResult, { status: 'error' }>;
type Transfer = {
  signal: AbortSignal;
  send: (task: FileTask) => Promise<ValidResult>;
  progress: (completed: number, total: number) => void;
};

function encode(bytes: ArrayBuffer) {
  const values = new Uint8Array(bytes);
  let text = '';
  for (let i = 0; i < values.length; i += 8192)
    text += String.fromCharCode(...values.subarray(i, i + 8192));
  return btoa(text);
}

export function decode(bytes: string) {
  const text = atob(bytes);
  if (!text.length || text.length > filePartSize || btoa(text) !== bytes)
    throw unavailable();
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

async function hash(data: ArrayBuffer) {
  if (!globalThis.crypto?.subtle) throw unavailable();
  return digest(data);
}

export async function uploadFile(
  transfer: Transfer,
  target: { id: string; field: string },
  mime: string,
  blob: Blob
) {
  const { send, signal, progress } = transfer;
  const { size } = blob;
  const count = fileParts(size);
  const load = (index: number) => {
    signal.throwIfAborted();
    return abortable(
      signal,
      readBlob(blob.slice(index * filePartSize, (index + 1) * filePartSize))
    );
  };
  // Match a reservation by the entire immutable manifest. A new process
  // can resume without persisting server leases, IDs or file bytes locally.
  let response: ValidResult;
  if (count === 1) {
    response = await send({
      ...target,
      action: 'stage',
      mime,
      bytes: encode(await load(0)),
    });
    if (response.status === 'staged') {
      progress(size, size);
      return response.file;
    }
  } else {
    const hashes: string[] = [];
    for (let i = 0; i < count; i++) hashes.push(await hash(await load(i)));
    response = await send({ ...target, action: 'begin', mime, size, hashes });
  }
  if (response.status !== 'upload' || response.next > count)
    throw unavailable();
  const { file, next } = response;
  try {
    if (next) progress(Math.min(size, next * filePartSize), size);
    for (let index = next; index < count; index++) {
      const bytes = encode(await load(index));
      const part = await send({
        ...target,
        action: 'part',
        file,
        index,
        bytes,
      });
      if (
        part.status !== 'upload' ||
        part.file !== file ||
        part.next !== index + 1
      )
        throw unavailable();
      progress(Math.min(size, part.next * filePartSize), size);
    }
    const result = await send({ ...target, action: 'finish', file });
    if (result.status !== 'staged' || result.file !== file) throw unavailable();
    return file;
  } catch (error) {
    // Leave an interrupted connection resumable. An explicit cancellation
    // releases the unfinished reservation if the same grant is still valid.
    if (signal.aborted)
      await send({ ...target, action: 'cancel', file }).catch(() => undefined);
    throw error;
  }
}

export async function downloadFile(
  { send, signal, progress }: Transfer,
  task: Extract<FileTask, { action: 'read' | 'export' }>
) {
  const result = await send(task);
  if (result.file !== task.file) throw unavailable();
  if (result.status === 'file') {
    const blob = new Blob([decode(result.bytes)], { type: result.mime });
    progress(blob.size, blob.size);
    return blob;
  }
  if (
    result.status !== 'manifest' ||
    result.hashes.length !== fileParts(result.size)
  )
    throw unavailable();
  const { mime, size, hashes } = result;
  if (task.action === 'export' && size > filePartSize)
    throw new PluginError(
      'limit',
      'A file exceeds the record archive entry limit'
    );
  const chunks: Blob[] = [];
  for (let part = 0; part < hashes.length; part++) {
    signal.throwIfAborted();
    const item = await send({ ...task, part });
    if (item.status !== 'file' || item.file !== task.file || item.mime !== mime)
      throw unavailable();
    const data = decode(item.bytes);
    if (
      data.length !== partBytes(size, part) ||
      (await hash(data.buffer)) !== hashes[part]
    )
      throw unavailable();
    chunks.push(new Blob([data]));
    progress(Math.min(size, (part + 1) * filePartSize), size);
  }
  // Verification and progress callbacks can outlive the last part request.
  // Reopen the same field under a fresh lease before releasing the Blob.
  const blob = new Blob(chunks, { type: mime });
  const current = await send(task);
  if (
    current.status !== 'manifest' ||
    current.file !== task.file ||
    current.mime !== mime ||
    current.size !== size ||
    current.hashes.length !== hashes.length ||
    current.hashes.some((value, index) => value !== hashes[index])
  )
    throw unavailable();
  return blob;
}
