import {
  edgeDocumentLimit,
  endKey,
  type Endpoint,
} from '@affine/realtime/record-edges';

import { type AccessContext, denied } from './access-session';
import { stale } from './confirmed-change';
import { services } from './doc-writes';
import { PluginError } from './errors';
import { readyMetadata } from './metadata-session';
import { capturePreview } from './native-preview-target';
import { readNote } from './note-reader';
import { isDenied } from './read-permission';
import type { BulkScope } from './record-bulk-scope';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

export type EdgeTargetGuard = {
  authorize: () => Promise<void>;
  check: () => void;
  missing: (endpoint: Endpoint) => boolean;
  visible: (endpoint: Endpoint) => boolean;
};

/** Keep every native endpoint attached to the same live document, account,
 * authority and block while waiting for review. A missing block belongs to
 * a still-readable page. An inaccessible page is never a placeholder. */
export async function withEdgeTargets<T>(
  context: AccessContext,
  active: BulkScope,
  ws: WorkspaceInfo,
  items: Endpoint[],
  mode: 'list' | 'export' | 'link' | 'unlink',
  run: (guard: EdgeTargetGuard) => Promise<T>
) {
  const { session } = active;
  const { binding, core, signal, workspace } = session;
  const copy = mode === 'link' || mode === 'export';
  const pages = new Map<string, Set<string>>();
  const missing = new Set<string>();
  const checks: (() => void)[] = [active.check];
  const approvals: (() => Promise<void>)[] = [];
  const stops: (() => void)[] = [];
  const track = (stop: () => void) => {
    if (signal.aborted) stop();
    else stops.push(stop);
  };
  const check = () => {
    for (const inspect of checks) inspect();
  };
  const guard: EdgeTargetGuard = {
    check,
    async authorize() {
      check();
      for (const approve of approvals) {
        await approve();
        check();
      }
    },
    missing: item => missing.has(endKey(item)),
    visible: item => item.kind === 'record' || pages.has(item.docId),
  };
  for (const item of items) {
    if (item.kind === 'record') continue;
    checkId(ws, item.docId);
    const blocks = pages.get(item.docId) ?? new Set<string>();
    if (item.kind === 'block') blocks.add(item.blockId);
    pages.set(item.docId, blocks);
  }
  if (!pages.size) return run(guard);
  if (pages.size > edgeDocumentLimit)
    throw new PluginError('limit', 'Too many linked notes');
  const docs = services({ binding }, workspace);
  await readyMetadata(session, docs, 5000);
  for (const id of pages.keys()) {
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    if (
      !meta ||
      meta.trash ||
      !binding.hasDocument(id) ||
      isDenied(binding, workspace, id)
    ) {
      if (mode !== 'list') throw denied();
      pages.delete(id);
    }
  }
  const ids = [...pages.keys()];
  const revoked = active.revoke;
  const resolved = new Map<string, { read: boolean; copy: boolean }>();
  const accessChanged = () => {
    for (const id of ids) {
      const read = binding.access?.known(workspace, id).read;
      const copied = binding.access?.copy?.(workspace, id);
      const old = resolved.get(id);
      if (
        read === 'denied' ||
        (old?.read && read !== 'allowed') ||
        (copy && (copied === 'denied' || (old?.copy && copied !== 'allowed')))
      ) {
        revoked();
        return;
      }
      resolved.set(id, {
        read: read === 'allowed',
        copy: copied === 'allowed',
      });
    }
  };
  async function attach(index: number): Promise<T> {
    check();
    if (index >= ids.length) {
      await guard.authorize();
      return run(guard);
    }
    const id = ids[index];
    return readNote(context, session, ws, id, async note => {
      const native = capturePreview(
        note,
        { kind: 'note', docId: id },
        context.entry.manifest.id
      );
      checks.push(native.check);
      for (const blockId of pages.get(id) ?? []) {
        const target = { kind: 'block' as const, docId: id, blockId };
        const blocks = note.body.getMap('blocks');
        if (!copy && !blocks.has(blockId)) {
          missing.add(endKey(target));
          checks.push(() => {
            if (blocks.has(blockId)) throw stale();
          });
          continue;
        }
        try {
          const capture = capturePreview(
            note,
            target,
            context.entry.manifest.id
          );
          checks.push(capture.check);
        } catch (error) {
          if (
            copy ||
            !(error instanceof PluginError) ||
            error.code !== 'not_found'
          )
            throw error;
          missing.add(endKey(target));
          const old = blocks.get(blockId);
          checks.push(() => {
            if (blocks.get(blockId) !== old) throw stale();
            if (!old) return;
            try {
              capturePreview(note, target, context.entry.manifest.id);
            } catch (error) {
              if (error instanceof PluginError && error.code === 'not_found')
                return;
              throw error;
            }
            throw stale();
          });
        }
      }
      approvals.push(async () => {
        await note.authorize();
        if (core.local) return;
        for (const permission of copy
          ? (['Doc_Read', 'Doc_Copy'] as const)
          : (['Doc_Read'] as const)) {
          const allowed = await session.request(async () =>
            binding.permission?.(workspace, permission, id, 'fresh')
          );
          if (allowed !== true) throw denied();
        }
      });
      return attach(index + 1);
    });
  }
  try {
    track(binding.accessChanged.subscribe(accessChanged));
    track(
      binding.changes.subscribe(change => {
        if (
          change.docId &&
          pages.has(change.docId) &&
          ['access', 'trashed', 'deleted', 'replaced'].includes(change.kind)
        )
          revoked();
      })
    );
    accessChanged();
    check();
    if (!core.local && ids.length)
      await session.request(async () =>
        Promise.all(
          ids.map(
            id =>
              new Promise<void>(ready => {
                track(
                  core.access.watchDocumentAccess(
                    id,
                    revoked,
                    revoked,
                    revoked,
                    false,
                    ready
                  )
                );
              })
          )
        )
      );
    return await attach(0);
  } finally {
    for (const stop of stops.reverse()) stop();
  }
}
/** Keep the earlier documents pinned while later owners authorize. A
 * snapshot match alone cannot protect the native notes and blocks that
 * are independent of record storage. */
export function withArchiveTargets<T>(
  context: AccessContext,
  active: BulkScope,
  targets: Endpoint[],
  run: (guard: Pick<EdgeTargetGuard, 'check' | 'authorize'>) => Promise<T>
) {
  const ws = { id: active.session.workspace.id };
  const groups = new Map<string, Map<string, Endpoint>>();
  for (const endpoint of targets) {
    if (endpoint.kind === 'record') continue;
    const page = groups.get(endpoint.docId) ?? new Map<string, Endpoint>();
    page.set(endKey(endpoint), endpoint);
    groups.set(endpoint.docId, page);
  }
  const docs = [...groups.values()];
  const guards: EdgeTargetGuard[] = [];
  const check = () => {
    active.check();
    for (const guard of guards) guard.check();
  };
  const authorize = async () => {
    check();
    for (const guard of guards) {
      await guard.authorize();
      check();
    }
  };
  const attach = (offset: number): Promise<T> => {
    check();
    if (offset >= docs.length) return run({ check, authorize });
    const items = docs
      .slice(offset, offset + edgeDocumentLimit)
      .flatMap(group => [...group.values()]);
    return withEdgeTargets(context, active, ws, items, 'export', guard => {
      guards.push(guard);
      return attach(offset + edgeDocumentLimit);
    });
  };
  return attach(0);
}
