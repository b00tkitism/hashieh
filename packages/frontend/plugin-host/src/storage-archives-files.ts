import { sha } from '@blocksuite/global/utils';

import { type AccessContext, denied } from './access-session';
import { heldBlobs, heldInfo } from './blob-refs';
import { PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import { readBlob } from './platform-call';
import type { BulkScope } from './record-bulk-scope';
import {
  invalidStorage,
  partLimit,
  staleStorage,
  type StorageBuffer,
  storageLimit,
  type StoredFiles,
} from './storage-archives-format';
import { assertBlock, type Pages } from './storage-archives-notes';
import { uploadProof } from './storage-archives-receipts';
import type { workspaceStorage } from './workspace-storage';

type Blobs = ReturnType<typeof workspaceStorage>['blobs'];
type Ref = StoredFiles['items'][number]['refs'][number];

export async function collectFiles(
  access: AccessContext,
  scope: BulkScope,
  pages: Pages,
  blobs: Blobs,
  buffer: StorageBuffer
) {
  const section: StoredFiles = { section: 'files', items: [] };
  const { workspace, signal } = scope.session;
  const { id } = access.entry.manifest;
  const held = new Map<string, Ref[]>();
  const add = (key: string, ref: Ref) => {
    const refs = held.get(key) ?? [];
    refs.push(ref);
    held.set(key, refs);
    if (held.size > 512 || refs.length > 1024) throw storageLimit();
  };
  for (const { key, block } of heldBlobs(workspace.rootYDoc, id))
    if (block === undefined) add(key, 'workspace');
  for (const [doc, page] of pages) {
    for (const { block, key } of heldBlobs(page.note.body, id)) {
      if (block === undefined) continue;
      assertBlock(page, block);
      add(key, { doc, block });
    }
  }
  if (!held.size) return section;
  const receipts = await uploadProof(access, workspace.id, [...held.keys()]);
  scope.check();
  if (!receipts || receipts.size !== held.size)
    throw new PluginError(
      'unavailable',
      'Some held files have no local upload receipt. Re-upload those files or omit the files section.'
    );
  for (const [key, refs] of held) {
    scope.check();
    const receipt = receipts.get(key);
    if (
      !receipt ||
      !Number.isSafeInteger(receipt.size) ||
      Math.sign(receipt.size) === -1
    )
      throw denied();
    if (receipt.size > partLimit) throw storageLimit();
    const blob = await bounded(() => abortable(signal, blobs.get(key)));
    if (!blob || blob.size !== receipt.size || blob.type !== receipt.mime)
      throw new PluginError(
        'not_downloaded',
        'Download the original workspace files and try again'
      );
    const data = await abortable(signal, readBlob(blob));
    if ((await sha(data)) !== key) throw invalidStorage();
    const item = { key, refs, mime: blob.type, slot: buffer.add(data) };
    buffer.measure(item);
    section.items.push(item);
  }
  return section;
}

export async function verifyFiles(
  section: StoredFiles,
  parts: ArrayBuffer[],
  signal: AbortSignal
) {
  for (const file of section.items) {
    signal.throwIfAborted();
    if (
      (await sha(parts[file.slot])) !== file.key ||
      new Blob([], { type: file.mime }).type !== file.mime
    )
      throw invalidStorage();
  }
}

export function compareFiles(
  owner: string,
  scope: BulkScope,
  pages: Pages,
  section: StoredFiles,
  parts: ArrayBuffer[]
) {
  const missing: [string, Ref][] = [];
  let conflicts = 0;
  const { workspace } = scope.session;
  for (const file of section.items) {
    let mismatch = false;
    for (const ref of file.refs) {
      const current = (() => {
        if (ref === 'workspace')
          return heldInfo(workspace.rootYDoc, undefined, owner, file.key);
        const page = pages.get(ref.doc);
        if (!page) throw denied();
        assertBlock(page, ref.block);
        return heldInfo(page.note.body, ref.block, owner, file.key);
      })();
      if (!current) missing.push([file.key, ref]);
      else if (
        (current.size !== undefined &&
          current.size !== parts[file.slot].byteLength) ||
        (current.mime !== undefined && current.mime !== file.mime)
      )
        mismatch = true;
    }
    if (mismatch) conflicts++;
  }
  // Existing holds can point to absent bytes. Re-publish each reviewed file
  // under the same native content ID, even when every reference survives.
  return { token: JSON.stringify(missing), conflicts, unchanged: 0, missing };
}

export async function restoreFiles(
  owner: string,
  scope: BulkScope,
  pages: Pages,
  section: StoredFiles,
  parts: ArrayBuffer[],
  blobs: Blobs,
  expected: string,
  authorize: () => Promise<void>
) {
  const check = () => {
    scope.check();
    const result = compareFiles(owner, scope, pages, section, parts);
    if (result.conflicts || result.token !== expected) throw staleStorage();
    return result.missing;
  };
  check();
  for (const file of section.items) {
    scope.check();
    const blob = new Blob([parts[file.slot]], { type: file.mime });
    const id = await blobs.put(blob, { signal: scope.session.signal });
    if (id !== file.key) throw staleStorage();
  }
  await authorize();
  for (const [key, ref] of check()) {
    scope.check();
    blobs.retain(key, ref);
  }
}
