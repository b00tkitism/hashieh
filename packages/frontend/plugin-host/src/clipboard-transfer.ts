import { sha } from '@blocksuite/global/utils';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import { reviewedSelectionClipboard } from './clipboard';
import {
  copySlice,
  type LiveSelection,
  liveSelection,
  sameEditor,
} from './clipboard-blocks';
import { encodeSelection } from './clipboard-codec';
import { type FileSource, tooLarge, unsupported } from './clipboard-rich';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import { inlineId } from './inline-types';
import { abortable, bounded } from './lifetime';
import {
  type NativePage,
  nativePage,
  type NativePageOptions,
} from './native-page';
import type { WorkspaceInfo } from './workspace';
import { workspaceFiles } from './workspace-files';

const blockIds = z.array(inlineId).min(1).max(64);

async function readFile(session: AccessSession, key: string) {
  try {
    return await abortable(
      session.signal,
      session.workspace.engine.blob.get(key)
    );
  } catch {
    session.validate();
    throw new PluginError(
      globalThis.navigator?.onLine === false ? 'offline' : 'unavailable',
      'Cannot read this attachment'
    );
  }
}

// Bound memory for both the snapshot and encoded files. A missing file must
// reject the whole transfer: the native adapter would otherwise omit it.
const fileLimit = 1024 * 1024;
async function loadFiles(
  session: AccessSession,
  files: FileSource[],
  data: DataContext
) {
  // BlobFrontend only exposes a full get or a workspace-wide listing.
  // Consult per-session proofs first, especially for images with size -1.
  const sizes = new Map<string, number>();
  for (const { key, size } of files) {
    const known = workspaceFiles(data.files, data.binding.session).verified.get(
      key
    )?.size;
    sizes.set(key, Math.max(size ?? 0, known ?? 0, sizes.get(key) ?? 0));
  }
  if ([...sizes.values()].reduce((sum, size) => sum + size, 0) > fileLimit)
    throw tooLarge();
  const result = new Map<string, Blob>();
  let total = 0;
  for (const { key, name, size, mime } of files) {
    session.validate();
    let file = result.get(key);
    if (!file) {
      if (typeof File === 'undefined') throw unsupported();
      const item = await readFile(session, key);
      session.validate();
      if (!item)
        throw new PluginError(
          'not_downloaded',
          'Download the attachment first'
        );
      total += item.data.byteLength;
      if (total > fileLimit) throw tooLarge();
      if (item.mime && item.mime.length > 256) throw unsupported();
      const bytes = Uint8Array.from(item.data);
      if ((await sha(bytes.buffer)) !== key) throw unsupported();
      session.validate();
      file = new File([bytes], name, { type: item.mime || mime });
      result.set(key, file);
    }
    if (
      (size !== undefined && file.size !== size) ||
      (mime && file.type && mime.toLowerCase() !== file.type)
    )
      throw unsupported();
  }
  return result;
}

// One bounded refresh per burst of workspace notices. These also fire for
// uploads unrelated to the selection. A newer notice makes any in-flight
// answer obsolete, and a failed recheck closes the review immediately.
function copyChecks(verify: () => Promise<void>, cancel: AbortController) {
  let generation = 0;
  let authorized = -1;
  let pending: Promise<void> | undefined;
  const busy = () =>
    new PluginError('busy', 'Copy access is changing. Try again.');
  const check = () => {
    if (authorized !== generation || pending) throw busy();
  };
  const refresh = () => {
    pending ??= Promise.resolve().then(async () => {
      for (let attempts = 0; attempts < 4; attempts++) {
        const started = generation;
        await verify();
        if (started === generation) {
          authorized = generation;
          pending = undefined;
          return;
        }
      }
      throw busy();
    });
    return pending;
  };
  return {
    notice() {
      generation++;
      if (!pending) refresh().catch(error => cancel.abort(error));
    },
    pending: () => pending,
    async fresh() {
      // A background check could have started before the last clipboard
      // write finished or before a slow file download. Always ask again.
      if (pending) await pending;
      await refresh();
      check();
    },
    check,
  };
}

async function reviewCopy(
  data: DataContext,
  context: AccessContext,
  page: NativePage,
  confirm: ConfirmChange | undefined,
  selection: LiveSelection | string[]
) {
  const { binding } = context.host;
  const { note } = page;
  const slice = copySlice(context, page, selection);
  const { targets } = slice;
  const invalidate = new AbortController();
  // Only a copy that includes a file can access workspace blob storage.
  const session = openAccess(
    context,
    { id: page.session.workspace.id },
    slice.files.length ? ['storage'] : [],
    AbortSignal.any([page.session.signal, invalidate.signal]),
    true
  );
  const { workspace } = session;
  const changed = () => invalidate.abort(stale());
  const revoked = () => invalidate.abort(denied());
  let copyConfirmed = false;
  const stop = binding.accessChanged.subscribe(() => {
    // Successful refreshes emit too. Cache entries can invalidate an
    // in-flight decision but never stand in for the fresh server check.
    if (
      binding.access?.known(workspace, note.id).read !== 'allowed' ||
      (!session.core.local &&
        copyConfirmed &&
        binding.access?.copy?.(workspace, note.id) !== 'allowed') ||
      targets.some(id => binding.access?.known(workspace, id).read === 'denied')
    )
      revoked();
  });
  const stopNote = binding.changes.subscribe(change => {
    if (
      change.kind === 'access' &&
      (change.docId === note.id || targets.includes(change.docId))
    )
      revoked();
  });
  const subscriptions: (() => void)[] = [];
  const offline = () =>
    invalidate.abort(
      new PluginError('offline', 'Reconnect to confirm copy access')
    );
  note.body.on('update', changed);
  try {
    const checks = copyChecks(async () => {
      session.validate();
      if (!session.core.local) {
        const ok = await session.request(async () =>
          binding.permission?.(workspace, 'Doc_Copy', note.id, 'fresh')
        );
        if (ok === false) throw denied();
        if (ok !== true)
          throw new PluginError('offline', 'Reconnect to confirm copy access');
        copyConfirmed = true;
      }
      await abortable(session.signal, page.authorize(targets, false));
      session.validate();
    }, invalidate);
    const clipboard = reviewedSelectionClipboard();
    try {
      return await confirmedChange(context, session, confirm, async () => {
        await checks.fresh();
        if (!session.core.local) {
          // A referenced note can be closed and have no editor subscriptions.
          // Watch only authorized IDs, including while fetching file bytes.
          globalThis.addEventListener?.('offline', offline);
          for (const id of new Set([note.id, ...targets])) {
            try {
              subscriptions.push(
                session.core.access.watchDocumentAccess(
                  id,
                  revoked,
                  offline,
                  offline,
                  id === note.id ? checks.notice : false
                )
              );
            } catch {
              offline();
            }
            session.validate();
          }
        }
        const files = await bounded(() =>
          loadFiles(session, slice.files, data)
        );
        // Cover both the subscription gap and any storage wait before
        // resolving titles or showing a single target in the prompt.
        if (targets.length || slice.files.length) await checks.fresh();
        else await checks.pending();
        checks.check();
        const title = page.title(note.id);
        const references = targets.map(id => ({
          id,
          name: page.title(id),
          blockIds: [...(slice.referencedBlocks.get(id) ?? [])],
        }));
        const check = () => {
          session.validate();
          page.validate(targets, false);
          if (!Array.isArray(selection)) sameEditor(context, page, selection);
          if (
            page.title(note.id) !== title ||
            references.some(ref => page.title(ref.id) !== ref.name)
          )
            throw stale();
        };
        const release = () => {
          check();
          checks.check();
        };
        release();
        let html: string | undefined;
        return {
          proposal: {
            kind: 'copy-selection',
            doc: { id: note.id, title },
            ids: slice.ids,
            excerpt: slice.text.slice(0, 512),
            references,
            links: slice.links,
            files: slice.files.map(({ key, name }) => ({
              id: key,
              name,
              size: files.get(key)?.size ?? 0,
            })),
          },
          accepted: clipboard.accepted,
          async authorize() {
            html = await encodeSelection(slice, files, session.signal, check);
            await clipboard.waitForTurn();
            await checks.fresh();
            release();
          },
          async commit() {
            if (!html) throw unsupported();
            await clipboard.commit({ text: slice.text, html, check: release });
            return 'copied' as const;
          },
        };
      });
    } finally {
      clipboard.dispose();
    }
  } finally {
    note.body.off('update', changed);
    globalThis.removeEventListener?.('offline', offline);
    for (const unsubscribe of subscriptions) unsubscribe();
    stopNote();
    stop();
    session.dispose();
  }
}

export function clipboardTransferAPI(
  data: DataContext,
  context: AccessContext,
  get: GetNote,
  confirm?: ConfirmChange
) {
  const open = nativePage(data, context, get);
  return {
    async requestCopyBlocks(
      workspace: WorkspaceInfo,
      id: string,
      ids: string[],
      options: NativePageOptions = {}
    ) {
      if (Array.isArray(ids) && ids.length > 64) throw tooLarge();
      const selected = parse(blockIds, ids);
      return await open({ id: workspace?.id }, id, options, 'copy', page =>
        reviewCopy(data, context, page, confirm, selected)
      );
    },
    async requestCopySelection(
      workspace: WorkspaceInfo,
      id: string,
      options: NativePageOptions = {}
    ) {
      // Capture the active selection before any asynchronous access check.
      const selected = liveSelection(context);
      return await open(
        { id: workspace?.id },
        id,
        options,
        'copy-selection',
        page => reviewCopy(data, context, page, confirm, selected)
      );
    },
  };
}
