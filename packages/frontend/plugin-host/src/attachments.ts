import type * as Y from 'yjs';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
} from './access-session';
import {
  type AttachmentAction,
  registerAttachmentAction,
  runAttachmentAction,
} from './attachment-actions';
import { type AttachmentInfo, inspectAttachment } from './attachment-model';
import { revealLocation } from './backlink-navigation';
import { parse, PluginError } from './errors';
import { awaitTables } from './lifetime';
import { type ReadableNote, readNote } from './note-reader';
import { checkId, validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    expectedVersion: z.string().min(1).max(128).optional(),
  })
  .strict();
type Options = z.infer<typeof options>;
const key = z.string().refine(validId);
const stale = () => new PluginError('stale', 'Read the attachment again');
const unavailable = () =>
  new PluginError('unavailable', 'Native viewer unavailable');

type Opened = {
  session: AccessSession;
  note: ReadableNote;
  info: AttachmentInfo;
  check: () => void;
  location: () => ReturnType<typeof inspectAttachment>['location'];
};

export function attachmentsAPI(context: AccessContext) {
  const {
    host: { binding },
  } = context;
  const scope = revisionScope(context, 'notes.read');

  async function access(
    workspace: WorkspaceInfo,
    docId: string,
    block: string,
    input: Options,
    use?: (value: Opened) => Promise<void>
  ): Promise<AttachmentInfo> {
    const ws = { id: workspace?.id };
    checkId(ws, docId);
    const blockId = parse(key, block);
    const { signal, expectedVersion } = parse(options, input);
    const session = openAccess(context, ws, ['notes.read'], signal, true);
    // Permission events can arrive before a previously authorized response.
    // Only a fresh, uninterrupted answer may deliver metadata or start UI.
    let revision = 0;
    let confirmed = 0;
    const stopAccess = binding.accessChanged.subscribe(() => {
      revision++;
    });
    const stopNote = binding.changes.subscribe(change => {
      if (change.kind === 'access' && change.docId === docId) revision++;
    });
    try {
      return await readNote(context, session, ws, docId, async note => {
        const { workspace } = session;
        const authorize = async () => {
          for (let attempt = 0; attempt < 2; attempt++) {
            const start = revision;
            await note.authorize();
            if (start === revision) {
              confirmed = revision;
              return;
            }
          }
          throw new PluginError('unavailable', 'Attachment access changed');
        };
        if (confirmed !== revision) await authorize();
        const read = () => {
          note.validate();
          const meta = workspace.docCollection.meta?.getDocMeta(docId);
          if (!meta || meta.trash) throw denied();
          return inspectAttachment(note.body, ws.id, docId, blockId);
        };
        const before = read().info;
        const version = scope(session) + before.version;
        if (expectedVersion !== undefined && expectedVersion !== version)
          throw stale();
        const info = { ...before, version };
        const location = () => {
          const latest = read();
          if (latest.info.version !== before.version) throw stale();
          return latest.location;
        };
        const check = () => {
          location();
        };
        if (use) {
          await use({
            session,
            info,
            note: { ...note, authorize },
            location,
            check,
          });
          if (confirmed !== revision) await authorize();
          check();
        }
        return info;
      });
    } finally {
      stopNote();
      stopAccess();
      session.dispose();
    }
  }

  async function show(
    { session, info, note, check, location }: Opened,
    preview: boolean
  ) {
    const { viewer, docId, blockId } = info;
    if (preview && viewer === 'none') throw unavailable();
    const peek = preview && (viewer === 'pdf' || viewer === 'image');
    if (peek ? !binding.openAttachment : !binding.openDoc) throw unavailable();
    const { signal } = session;
    if (binding.waitForNavigation)
      await awaitTables(signal, binding.waitForNavigation);
    await note.authorize();
    check();
    if (peek) {
      const open = binding.openAttachment;
      if (!open) throw unavailable();
      await awaitTables(signal, pending =>
        open(docId, blockId, viewer, check, pending, note.authorize)
      );
      return;
    }
    // A native preview otherwise covers the source even if the same page
    // is already mounted and revealLocation can scroll without navigating.
    binding.uncoverAttachmentSource?.();
    check();
    await revealLocation(
      binding,
      note,
      location,
      signal,
      check,
      note.authorize
    );
  }

  const dispatch = async (
    info: AttachmentInfo,
    body: Y.Doc,
    signal: AbortSignal,
    callback: AttachmentAction['run']
  ) => {
    await access(
      { id: info.workspaceId },
      info.docId,
      info.blockId,
      { signal, expectedVersion: info.version },
      async current => {
        if (current.note.body !== body) throw stale();
        await runAttachmentAction(
          context,
          current.info,
          current.session.signal,
          current.check,
          callback
        );
      }
    );
  };

  return {
    get: (
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      opts: Options = {}
    ) => access(ws, docId, blockId, opts),
    open: (
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      opts: Options = {}
    ) => access(ws, docId, blockId, opts, current => show(current, true)),
    reveal: (
      ws: WorkspaceInfo,
      docId: string,
      blockId: string,
      opts: Options = {}
    ) => access(ws, docId, blockId, opts, current => show(current, false)),
    registerAction: (action: AttachmentAction) =>
      registerAttachmentAction(context, scope, dispatch, action),
  };
}
