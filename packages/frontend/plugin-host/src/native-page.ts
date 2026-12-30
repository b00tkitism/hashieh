import type * as Y from 'yjs';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import { blockAccess } from './block-access';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import { type ReadableNote, readNote } from './note-reader';
import { isDenied } from './read-permission';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
export type NativePageOptions = z.infer<typeof options>;
export type NativePage = ReturnType<typeof pageAccess>;
const missing = () => new PluginError('not_found', 'Note unavailable');

const grants = {
  read: ['notes.read'],
  'anchors.read': ['notes.read', 'storage'],
  'anchors.write': ['notes.read', 'storage', 'workspace.write'],
  write: ['notes.read', 'workspace.write'],
  external: ['notes.read', 'workspace.write', 'embeds.external'],
  copy: ['notes.read', 'clipboard.copy'],
  'copy-selection': ['notes.read', 'clipboard.copy', 'editor.observe'],
} as const;

/** Open and authorize only the requested page. The title and write checks are
 * shared by the native block and inline editors, including on approval. */
export function nativePage(
  data: DataContext,
  context: AccessContext,
  get: GetNote
) {
  return async function withHandle<T>(
    ws: WorkspaceInfo,
    id: string,
    opts: NativePageOptions,
    mode: keyof typeof grants,
    work: (page: NativePage) => Promise<T>
  ) {
    checkId(ws, id);
    const { signal } = parse(options, opts);
    // A copy review may refresh closed references in the background. Stop
    // those requests as soon as the review ends, including on cancellation.
    const review =
      mode === 'copy' || mode === 'copy-selection'
        ? new AbortController()
        : undefined;
    const pending =
      review && signal
        ? AbortSignal.any([signal, review.signal])
        : (review?.signal ?? signal);
    const session = openAccess(context, ws, grants[mode], pending, true);
    try {
      return await readNote(context, session, ws, id, async note => {
        const doc = await get(ws, id, {
          requireContent: true,
          signal: session.signal,
        });
        try {
          note.validate();
          return await work(pageAccess(data, ws, session, note, doc));
        } finally {
          doc.dispose();
        }
      });
    } finally {
      review?.abort();
      session.dispose();
    }
  };
}

function pageAccess(
  data: DataContext,
  ws: WorkspaceInfo,
  session: AccessSession,
  note: ReadableNote,
  doc: Awaited<ReturnType<GetNote>>
) {
  const { workspace, signal } = session;
  const { id, body } = note;
  const document = workspace.docCollection.docs.get(id);
  if (!document) throw missing();
  const { binding } = data;
  const blocks = body.getMap<Y.Map<unknown>>('blocks');
  const api = blockAccess(
    blocks,
    () => note.validate(),
    () => binding.editor?.(body) ?? binding.notes.editor(document)
  );
  function title(target: string) {
    checkId(ws, target);
    if (isDenied(binding, workspace, target)) throw denied();
    const meta = workspace.docCollection.meta?.getDocMeta(target);
    if (!meta || meta.trash || !binding.hasDocument(target)) throw missing();
    return meta.title ?? '';
  }
  function validate(targets: string[], write: boolean) {
    note.validate();
    title(id);
    for (const target of targets) {
      title(target);
    }
    if (write) {
      if (!doc.canWrite || !data.mayWrite())
        throw new PluginError(
          'read_only',
          'A read-only note cannot be changed'
        );
      if (binding.access?.known(workspace, id).write === 'denied')
        throw denied();
    }
  }
  async function authorize(targets: string[], write: boolean) {
    // Check cloud visibility before consulting cached titles or existence.
    // An unknown ID must look like any other inaccessible target.
    validate([], write);
    for (const target of targets) {
      checkId(ws, target);
    }
    await note.authorize();
    const permitted = await readableSubset(session, targets);
    if (targets.some(id => !permitted.has(id))) throw denied();
    if (write) {
      const verify = async () =>
        binding.permission?.(workspace, 'Doc_Update', id, 'fresh');
      const ok = session.core.local
        ? await bounded(() => abortable(signal, verify()))
        : await session.request(verify);
      if (ok === false) throw denied();
      if (ok !== true)
        throw new PluginError('offline', 'Reconnect to confirm note access');
    }
    validate(targets, write);
  }
  return { session, note, doc, api, title, validate, authorize };
}
