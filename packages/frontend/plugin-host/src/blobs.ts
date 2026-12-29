import { sha } from '@blocksuite/global/utils';
import * as Y from 'yjs';

import {
  type BlobInfo,
  foldSteps,
  heldBlobs,
  heldByStep,
  heldInfo,
  mayHoldBlobs,
  releaseBlob,
  renewStep,
  retainBlob,
  retainInStep,
  validKey,
} from './blob-refs';
import type { DataContext } from './doc-handle';
import { PluginError, stored } from './errors';
import { copy } from './json';
import { abortable } from './lifetime';
import { readBlob } from './platform-call';
import {
  callSignal,
  isDenied,
  requireWorkspaceData,
  whenOpen,
} from './read-permission';
import type { uploadReceipts } from './storage-archives-receipts';
import { runningWrite } from './transactions';
import type { BlobState, Workspace, WorkspaceInfo } from './workspace';
import { workspaceFiles } from './workspace-files';

type BlobRef = 'workspace' | { doc: string; block: string };
type HeldBlob = BlobInfo & { key: string; refs: BlobRef[] };
type Held = BlobInfo & { key: string; block?: string };

function parseRef(ref: BlobRef) {
  // Plugins pass this without type checks. A misspelled field must not turn a
  // file that belongs to one block into one that is never cleaned up.
  if (ref === 'workspace') {
    return undefined;
  }
  if (typeof ref?.doc !== 'string' || typeof ref.block !== 'string') {
    throw new PluginError(
      'invalid',
      "Expected 'workspace' or a document and block ID"
    );
  }
  return { doc: ref.doc, block: ref.block };
}

function firstState(workspace: Workspace, key: string) {
  return new Promise<BlobState | undefined>(resolve => {
    const states = workspace.engine.blob.blobState$?.(key);
    if (!states) {
      resolve(undefined);
      return;
    }
    const done = (state?: BlobState) => {
      clearTimeout(timer);
      resolve(state);
      queueMicrotask(() => subscription.unsubscribe());
    };
    const timer = setTimeout(done, 1000);
    const subscription = states.subscribe(done);
  });
}

async function upload(
  workspace: Workspace,
  key: string,
  signal: AbortSignal,
  force: boolean
) {
  if (workspace.flavour === 'local') {
    // The engine reports success when there is nowhere to upload to.
    throw new PluginError('unavailable', 'This workspace has no server');
  }
  try {
    const { blob } = workspace.engine;
    // Only the wait can be cancelled. The upload itself goes on.
    if (blob.upload && (await abortable(signal, blob.upload(key, force)))) {
      return;
    }
  } catch (cause) {
    signal.throwIfAborted();
    // The storage worker passes on the message of an error, not its class.
    const message = cause instanceof Error ? cause.message : String(cause);
    const state = await abortable(signal, firstState(workspace, key));
    const code = state?.overSize
      ? 'limit'
      : /over capacity/i.test(message)
        ? 'quota'
        : /^Blob .* not found$/.test(message)
          ? 'not_found'
          : globalThis.navigator?.onLine === false
            ? 'offline'
            : 'unavailable';
    throw new PluginError(code, message, { cause });
  }
  throw new PluginError('unavailable', 'Upload unavailable');
}

export function workspaceBlobs(
  { binding, id, lifetime, check, writers, files }: DataContext,
  openDocument: (ws: WorkspaceInfo, docId: string) => Promise<unknown>,
  receipt?: ReturnType<typeof uploadReceipts>
) {
  /** Size and type of a file, as far as known without waiting for storage. */
  function describe(workspace: Workspace, key: string): BlobInfo {
    const { verified, released } = workspaceFiles(files, binding.session);
    const known = verified.get(key) ?? released.get(key);
    if (known?.mime) {
      return known;
    }
    const docs = [...workspace.docCollection.docs.values()]
      .filter(document => document.loaded)
      .map(document => document.spaceDoc);
    for (const doc of [workspace.rootYDoc, ...docs]) {
      for (const { key: other, size, mime } of heldBlobs(doc, id)) {
        if (other === key && mime) {
          return { size, mime };
        }
      }
    }
    return known ?? {};
  }

  /** Wait for work, but not longer than the plugin, workspace and caller. */
  async function during<T>(
    workspace: Workspace,
    external: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>
  ) {
    const validate = () => {
      check('storage');
      if (binding.workspace !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      external?.throwIfAborted();
    };
    validate();
    try {
      return await work(callSignal(binding, lifetime, external));
    } finally {
      // Say why the wait ended instead of a plain AbortError.
      validate();
    }
  }

  /** The root and block of a reference, if this plugin may change it now. */
  function target(ref: BlobRef, workspace: Workspace, add: boolean) {
    const place = parseRef(ref);
    if (!place) {
      binding.writable();
      return { doc: workspace.rootYDoc };
    }
    const document = binding.hasDocument(place.doc)
      ? workspace.docCollection.docs.get(place.doc)
      : undefined;
    if (!document) {
      throw new PluginError('not_found', `Unknown document ${place.doc}`);
    }
    const assertWritable = writers.get(document.spaceDoc);
    if (!assertWritable) {
      throw new PluginError(
        'closed',
        'Open the document with ctx.docs.get first'
      );
    }
    assertWritable();
    if (add && !document.spaceDoc.getMap('blocks').has(place.block)) {
      throw new PluginError('not_found', 'Unknown block');
    }
    return { doc: document.spaceDoc, block: place.block };
  }

  // Work for after the running transactions, in one transaction per document.
  const later = new Map<Y.Doc, (() => void)[]>();

  /** Run `work` outside Undo once every running transaction has ended. */
  function afterwards(doc: Y.Doc, work: () => void) {
    const queue = later.get(doc);
    if (queue) {
      queue.push(work);
      return;
    }
    const works = [work];
    later.set(doc, works);
    doc.once('afterAllTransactions', () => {
      later.delete(doc);
      doc.transact(() => works.forEach(run => run()), id);
    });
  }

  function retain(ref: BlobRef, workspace: Workspace, key: string) {
    const { doc, block } = target(ref, workspace, true);
    const place = [doc, block, id, key] as const;
    const running = runningWrite(doc);
    if (!heldInfo(...place)) {
      // Inside DocHandle.transact this joins the plugin's own Undo step. By
      // itself it is no step: Undo would appear to do nothing.
      const details = describe(workspace, key);
      const hold = running?.undoable ? retainInStep : retainBlob;
      doc.transact(() => hold(...place, details), id);
      return;
    }
    // What the hold does not say yet about the file.
    const missing = () => {
      const held = heldInfo(...place);
      const details =
        held && held.mime === undefined ? describe(workspace, key) : undefined;
      return details?.mime === undefined ? undefined : details;
    };
    const complete = () => {
      const details = missing();
      if (details && !renewStep(...place, details)) {
        retainBlob(...place, details);
      }
    };
    // Plugins repeat this when a page opens or for every change. That alone
    // edits the page only if there is something to add.
    if (!running) {
      if (missing()) {
        doc.transact(({ origin }) => {
          // The app's own transactions can be part of an Undo step.
          if (origin === id) {
            complete();
          }
        }, id);
      }
      return;
    }
    running.finish.push(changed => {
      if (!heldInfo(...place)) {
        return;
      }
      if (!changed) {
        // This must not become an Undo step without a visible effect.
        if (missing()) {
          afterwards(doc, complete);
        }
        return;
      }
      // The plugin changes something that needs the file. Only a new entry
      // outlives a release on another device.
      if (!running.undoable) {
        retainBlob(...place, missing());
        return;
      }
      // Undo of this step takes back an entry that the step adds, and leaves
      // every hold from before alone. If an earlier step of this session has
      // an entry, that step is the one to take it back.
      if (heldByStep(...place)) {
        afterwards(doc, () => renewStep(...place, missing()));
      } else {
        retainInStep(...place, { ...heldInfo(...place), ...missing() });
        afterwards(doc, () => foldSteps(...place));
      }
    });
  }

  function changing(key: string) {
    check('storage');
    check('workspace.write');
    if (!validKey(key)) {
      throw new PluginError('invalid', 'Expected a blob key');
    }
    return binding.require();
  }

  /** References in one document, without opening it. */
  async function held(
    workspace: Workspace,
    docId: string,
    signal: AbortSignal
  ) {
    const read = (doc: Y.Doc) => [...heldBlobs(doc, id)];
    const bound = binding.bindDocument({ id: workspace.id }, docId, lifetime);
    if (!bound || isDenied(binding, workspace, docId)) {
      return [];
    }
    const { document } = bound;
    if (!document.loaded) {
      const record = await whenOpen(workspace.engine.doc.storage, storage =>
        storage.getDoc(docId)
      );
      signal.throwIfAborted();
      if (!bound.isOpen()) {
        return [];
      }
      if (!document.loaded) {
        if (!record || !mayHoldBlobs(record.bin)) {
          return [];
        }
        const temporary = new Y.Doc({ guid: docId });
        try {
          Y.applyUpdate(temporary, record.bin);
          return read(temporary);
        } finally {
          temporary.destroy();
        }
      }
    }
    // A plugin that loaded it can be done with it in the meantime.
    const release = bound.use();
    try {
      await bound.waitForLoad(signal);
      return read(document.spaceDoc);
    } catch (error) {
      signal.throwIfAborted();
      if (!bound.isOpen()) {
        return [];
      }
      throw error;
    } finally {
      release();
    }
  }

  async function inventory(workspace: Workspace, signal: AbortSignal) {
    const files = new Map<string, HeldBlob>();
    const add = (docId: string, refs: Iterable<Held>) => {
      for (const { key, block, size, mime } of refs) {
        const file = files.get(key) ?? { key, refs: [] };
        files.set(key, file);
        file.size ??= size;
        file.mime ??= mime;
        file.refs.push(
          block === undefined ? 'workspace' : { doc: docId, block }
        );
      }
    };
    add('', heldBlobs(workspace.rootYDoc, id));
    const ids = [...workspace.docCollection.docs.keys()];
    for (let offset = 0; offset < ids.length; offset += 4) {
      const batch = ids.slice(offset, offset + 4);
      const results = await abortable(
        signal,
        Promise.all(batch.map(docId => held(workspace, docId, signal)))
      );
      results.forEach((refs, index) => add(batch[index], refs));
    }
    const result = [...files.values()];
    if (
      result.some(({ size, mime }) => size === undefined || mime === undefined)
    ) {
      const { storage } = workspace.engine.blob;
      const local = storage
        ? await abortable(
            signal,
            whenOpen(storage, storage => storage.list())
          )
        : [];
      const known = new Map(local.map(item => [item.key, item]));
      for (const file of result) {
        file.size ??= known.get(file.key)?.size;
        file.mime ??= known.get(file.key)?.mime;
      }
    }
    return result.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  return {
    watch(key: string, callback: (state: BlobState) => void) {
      check('storage');
      const workspace = requireWorkspaceData(binding);
      const { session } = binding;
      const notify = lifetime.timed('event:blobs', callback);
      const subscription = workspace.engine.blob
        .blobState$?.(key)
        .subscribe(state => {
          if (
            !lifetime.disposed &&
            !session.aborted &&
            binding.workspace === workspace
          ) {
            notify(copy(state));
          }
        });
      const off = binding.closed.subscribe(() => handle.dispose());
      const handle = lifetime.add(() => {
        subscription?.unsubscribe();
        off();
      }, 'event:blobs');
      if (session.aborted) handle.dispose();
      return handle;
    },
    async retry(key: string, options?: { signal?: AbortSignal }) {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      await during(workspace, options?.signal, signal =>
        // The server can have deleted a file it once confirmed.
        upload(workspace, key, signal, true)
      );
    },
    async listLocal() {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      const { storage } = workspace.engine.blob;
      const items = await during(
        workspace,
        undefined,
        async signal =>
          storage &&
          abortable(
            signal,
            whenOpen(storage, storage => storage.list())
          )
      );
      check('workspace.write');
      if (binding.writable() !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      return (items ?? []).map(({ key, size, mime }) => ({
        key,
        size,
        mime,
      }));
    },
    async get(key: string) {
      check('storage');
      const workspace = requireWorkspaceData(binding);
      const { session } = binding;
      const result = await workspace.engine.blob.get(key);
      check('storage');
      if (session.aborted || binding.workspace !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      if (!result) {
        workspaceFiles(files, session).verified.delete(key);
        return undefined;
      }
      const { data, mime } = result;
      workspaceFiles(files, session).verified.set(key, {
        size: data.length,
        mime,
      });
      return new Blob([new Uint8Array(data)], { type: mime });
    },
    async put(
      blob: Blob,
      options: {
        ref?: BlobRef;
        waitForUpload?: boolean;
        signal?: AbortSignal;
      } = {}
    ) {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      const { session } = binding;
      const { ref, waitForUpload } = options;
      options.signal?.throwIfAborted();
      const validate = () => {
        check('storage');
        check('workspace.write');
        if (session.aborted || binding.workspace !== workspace) {
          throw new PluginError('closed', 'Closed workspace');
        }
        options.signal?.throwIfAborted();
      };
      if (ref !== undefined) {
        // Fail before storing a file that nothing would hold.
        const place = parseRef(ref);
        if (place) {
          await openDocument({ id: workspace.id }, place.doc);
          validate();
        }
        target(ref, workspace, true);
      }
      const remember = receipt?.(workspace);
      const bytes = await readBlob(blob);
      // The sync server checks the native BlockSuite blob ID on upload.
      const key = await sha(bytes);
      const details = { size: bytes.byteLength, mime: blob.type };
      validate();
      binding.writable();
      await stored(
        workspace.engine.blob.set({
          key,
          data: new Uint8Array(bytes),
          mime: details.mime,
        })
      );
      validate();
      workspaceFiles(files, session).verified.set(key, details);
      if (ref !== undefined) {
        const { doc, block } = target(ref, workspace, true);
        doc.transact(() => retainBlob(doc, block, id, key, details), id);
      }
      // Optional local evidence for future portability. A device without
      // IndexedDB must still support ordinary uploads.
      if (remember) {
        await remember(key, details).catch(() => undefined);
        validate();
      }
      if (waitForUpload) {
        await during(workspace, options.signal, signal =>
          // Storing the file has already started an upload. Join it.
          upload(workspace, key, signal, false)
        );
      }
      return key;
    },
    retain(key: string, ref: BlobRef) {
      retain(ref, changing(key), key);
    },
    release(key: string, ref: BlobRef) {
      const workspace = changing(key);
      const { doc, block } = target(ref, workspace, false);
      const held = heldInfo(doc, block, id, key);
      if (held?.mime !== undefined) {
        workspaceFiles(files, binding.session).released.set(key, held);
      }
      doc.transact(() => releaseBlob(doc, block, id, key), id);
    },
    async list(options?: { signal?: AbortSignal }) {
      check('storage');
      const workspace = requireWorkspaceData(binding);
      return during(workspace, options?.signal, signal =>
        inventory(workspace, signal)
      );
    },
  };
}
