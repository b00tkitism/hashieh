import { z } from 'zod';

import { auditOperation } from './access-audit';
import { type AccessContext, openAccess } from './access-session';
import {
  type BackupRequest,
  type Offer,
  stale,
  unavailable,
} from './desktop-backup-adapter';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { abortable, awaitTables, invoke } from './lifetime';
import { hasWriters } from './local-writer';
import type { Manifest } from './manifest';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

type Stage = 'checking' | 'selecting' | 'review' | 'writing' | 'done';
type Skip = 'invalid-workspace' | 'unsupported-file' | 'missing-archive';
type Result = {
  status: 'completed' | 'cancelled' | 'skipped';
  skipped: Skip[];
  newWorkspaceId?: string;
};
type Kind = BackupRequest['kind'] | 'settings';
type Grant = Manifest['capabilities'][number];
const options = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
    onProgress: z
      .custom<(stage: Stage) => void>(fn => typeof fn === 'function')
      .optional(),
  })
  .strict();
type Options = z.infer<typeof options>;
const active = new WeakSet<Host>();
const cancelled = (): Result => ({ status: 'cancelled', skipped: [] });
const skipped = (reason: Skip): Result => ({
  status: 'skipped',
  skipped: [reason],
});

function permissions(kind: Kind): Grant[] {
  switch (kind) {
    case 'settings':
      return ['settings.open'];
    case 'export':
      return ['workspaces.export', 'notes.read'];
    default:
      return ['workspaces.import', 'workspaces.create'];
  }
}

async function request(
  context: AccessContext,
  kind: Kind,
  input: Options,
  workspace?: WorkspaceInfo,
  markApproved?: () => void
): Promise<Result> {
  const { host, entry } = context;
  const { binding } = host;
  const grants = permissions(kind);
  grants.forEach(context.check);
  const { signal: caller, onProgress } = parse(options, input);
  caller?.throwIfAborted();
  const bind = binding.desktopBackups;
  const navigation = binding.workbench;
  if (!bind || !navigation || host.isShared) throw unavailable();
  if (kind === 'export' && !validId(workspace?.id))
    throw new PluginError('invalid', 'Expected a workspace');
  const ws = workspace ?? binding.current;
  if (!ws) throw new PluginError('closed', 'Open a workspace first');
  if (active.has(host))
    throw new PluginError('busy', 'Finish the previous backup request first');
  const stop = new AbortController();
  const session = openAccess(
    context,
    { id: ws.id },
    grants,
    caller ? AbortSignal.any([caller, stop.signal]) : stop.signal,
    true
  );
  const { signal } = session;
  const timeout = setTimeout(
    () => stop.abort(new PluginError('timeout', 'Backup review expired')),
    120000
  );
  active.add(host);
  const release: Array<() => void> = [session.dispose];
  let pending: Promise<unknown> | undefined;
  try {
    // A cached cloud database can contain notes that no longer belong
    // to the current account. Page export checks rights independently.
    if (
      kind === 'export' &&
      (!session.core.local || session.workspace.flavour !== 'local')
    )
      throw unavailable();
    if (binding.waitForNavigation)
      await awaitTables(signal, binding.waitForNavigation);
    session.validate();
    const pane = navigation();
    const invalidate = () => stop.abort(stale());
    release.push(pane.watch(invalidate));
    const native = bind();
    release.push(native.watchAccounts(invalidate));
    const original = native.name();
    const guard = () => {
      session.validate();
      if (binding.desktopBackups !== bind || binding.workbench !== navigation)
        throw stale();
      pane.check();
      if (kind === 'export') {
        if (native.name() !== original) throw stale();
        if (!native.saved() || hasWriters() || host.unsavedWork.labels().length)
          throw new PluginError(
            'busy',
            'Save the workspace before making a backup'
          );
      }
    };
    const step = (stage: Stage) => {
      session.validate();
      if (onProgress)
        invoke(() => onProgress(stage), 'Backup progress callback failed');
      session.validate();
      if (stage !== 'done') {
        guard();
        if (!native.available())
          throw new PluginError('busy', 'Close the other dialog first');
      }
    };
    step('checking');
    if (kind === 'settings') {
      const open = binding.openSettingsPage;
      if (!open) throw unavailable();
      open('backup', guard);
      step('done');
      return { status: 'completed', skipped: [] };
    }
    native.requireDialogs();
    const { name, id } = entry.manifest;
    const review = { signal, owner: { name, id } };
    step('selecting');
    let proposal: BackupRequest;
    if (kind === 'recover') {
      const archive = await native.review.choose(review, async offset => {
        guard();
        const page = await abortable(signal, native.page(offset));
        guard();
        return page;
      });
      signal.throwIfAborted();
      if (!archive) return cancelled();
      proposal = { kind, archive };
    } else {
      const labels = native.review.labels(kind);
      const title =
        labels.title + ' · ' + name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ');
      proposal =
        kind === 'export'
          ? { kind, ...labels, title, id: session.workspace.id, name: original }
          : { kind, ...labels, title };
    }
    guard();
    const selected = native.select(proposal);
    let offer: Offer;
    try {
      offer = await abortable(signal, selected);
    } catch (error) {
      // An OS picker can remain open after the caller has stopped waiting.
      // Decline any late choice without handing it to a new request.
      pending = selected.then(late =>
        late.status === 'selected' ? native.discard(late.token) : undefined
      );
      throw error;
    }
    if (offer.status === 'selected') {
      const { token } = offer;
      let submitted = false;
      try {
        step('review');
        const approved = await native.review.approve(review, proposal, offer);
        signal.throwIfAborted();
        if (!approved) return cancelled();
        markApproved?.();
        step('writing');
        const committed = native.commit(token, kind);
        submitted = true;
        pending = committed;
        const result = await abortable(signal, committed);
        pending = undefined;
        session.validate();
        if (result.status === 'failed') throw unavailable();
        if (result.status === 'stale') throw stale();
        step('done');
        if (result.status === 'imported')
          return {
            status: 'completed',
            skipped: [],
            newWorkspaceId: result.workspaceId,
          };
        if (result.status === 'saved')
          return { status: 'completed', skipped: [] };
        return skipped(result.status);
      } finally {
        if (!submitted) pending = native.discard(token);
      }
    }
    guard();
    switch (offer.status) {
      case 'cancelled':
        return cancelled();
      case 'failed':
        throw unavailable();
      case 'stale':
        throw stale();
      default:
        step('done');
        return skipped(offer.status);
    }
  } catch (error) {
    caller?.throwIfAborted();
    session.validate();
    if (error instanceof PluginError) throw error;
    // Electron and database exceptions can include a private full path.
    throw unavailable();
  } finally {
    clearTimeout(timeout);
    for (const close of release.reverse())
      invoke(close, 'Backup cleanup failed');
    if (pending) {
      const settled = () => active.delete(host);
      void pending.then(settled, settled);
    } else active.delete(host);
  }
}

export function desktopBackupsAPI(context: AccessContext) {
  return {
    async openBackups(options: Options = {}) {
      await request(context, 'settings', options);
    },
    requestExport: (ws: WorkspaceInfo, options: Options = {}) =>
      auditOperation(context.host, context.entry, 'backup', 'export', mark =>
        request(context, 'export', options, ws, () => mark(undefined, true))
      ),
    requestImport: (options: Options = {}) =>
      auditOperation(context.host, context.entry, 'backup', 'import', mark =>
        request(context, 'import', options, undefined, () =>
          mark(undefined, true)
        )
      ),
    requestRecovery: (options: Options = {}) =>
      auditOperation(context.host, context.entry, 'backup', 'recover', mark =>
        request(context, 'recover', options, undefined, () =>
          mark(undefined, true)
        )
      ),
  };
}
