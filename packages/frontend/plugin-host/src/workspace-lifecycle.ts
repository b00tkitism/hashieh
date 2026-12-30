import { z } from 'zod';

import { auditOperation } from './access-audit';
import { type AccessContext, openAccess } from './access-session';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { abortable, awaitTables, invoke } from './lifetime';
import { hasWriters } from './local-writer';
import { remoteError } from './organisation-shared';
import { validId } from './reviewed-note';
import {
  type Candidate,
  changed,
  type Creation,
  unavailable,
  type WorkspaceLifecycleAdapter,
} from './workspace-lifecycle-adapter';
import { validName } from './workspace-lifecycle-dialog';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.infer<typeof options>;
type Grant = 'workspaces.open' | 'workspaces.create' | 'workspaces.cross';
const occupied = new WeakSet<Host>();
const writing = new WeakSet<Host>();
const busy = () =>
  new PluginError('busy', 'Finish the previous workspace action first');
const offline = () =>
  new PluginError('offline', 'Reconnect to confirm workspace access');
const describe = ({ id, name, destination }: Candidate) => ({
  id,
  ...(name ? { name } : {}),
  kind: destination.cloud ? ('cloud' as const) : ('local' as const),
});

type Operation = {
  native: WorkspaceLifecycleAdapter;
  current: Candidate;
  review: { owner: { name: string; id: string }; signal: AbortSignal };
  authorize: (row: Candidate) => Promise<void>;
  validate: () => void;
  leave: () => void;
  create: (draft: Creation) => Promise<ReturnType<typeof describe>>;
};

/** A selection is metadata, not a handle to another workspace. All open
 * document APIs keep using the normal bound workspace and grant checks. */
async function operate<T>(
  context: AccessContext,
  capability: Grant,
  input: Options,
  act: (operation: Operation) => Promise<T>
) {
  const { entry, host, check } = context;
  check(capability);
  const { signal: external } = parse(options, input);
  external?.throwIfAborted();
  const { binding } = host;
  const ws = binding.current;
  if (!ws) throw new PluginError('closed', 'Open a workspace first');
  if (occupied.has(host) || writing.has(host)) throw busy();
  const stop = new AbortController();
  const invalidate = (error: PluginError) => stop.abort(error);
  const disconnected = () => stop.abort(offline());
  const session = openAccess(
    context,
    ws,
    [capability],
    external ? AbortSignal.any([external, stop.signal]) : stop.signal,
    true
  );
  occupied.add(host);
  const timer = setTimeout(
    () => stop.abort(new PluginError('timeout', 'Workspace review expired')),
    120000
  );
  const release: Array<() => void> = [session.dispose];
  try {
    const { signal } = session;
    const bind = binding.workspaceLifecycle;
    const navigation = binding.workbench;
    if (!bind || !navigation) throw unavailable();
    // onDidOpen can run before WorkbenchRoot has installed the new
    // workspace's initial route. Bind the review to the first ready view,
    // while guarding the account and workspace for the entire wait.
    if (binding.waitForNavigation)
      await awaitTables(signal, binding.waitForNavigation);
    session.validate();
    if (binding.workspaceLifecycle !== bind || binding.workbench !== navigation)
      throw changed();
    const pane = navigation();
    release.push(
      pane.watch(() => invalidate(changed('Workspace route changed')))
    );
    pane.check();
    const native = bind();
    const current = native.rows.find(
      row =>
        row.id === ws.id &&
        row.destination.flavour === session.workspace.flavour
    );
    if (!current) throw unavailable();
    let target: Candidate | undefined;
    let creating: Creation | undefined;
    const unchanged = () => {
      native.checkRow(current);
      if (target) native.checkRow(target);
      if (creating) native.checkCreation(creating.destination);
    };
    release.push(native.watch(unchanged, invalidate));
    const validate = () => {
      session.validate();
      if (
        binding.workspaceLifecycle !== bind ||
        binding.workbench !== navigation
      )
        throw changed();
      pane.check();
      unchanged();
      if (
        (target?.destination.cloud || creating?.destination.cloud) &&
        globalThis.navigator?.onLine === false
      )
        throw offline();
      if (!native.available()) throw unavailable();
    };
    const leave = () => {
      validate();
      if (
        !native.canLeave() ||
        host.unsavedWork.labels().length ||
        hasWriters()
      )
        throw new PluginError(
          'busy',
          'Save pending work before switching workspace'
        );
    };
    const online = () => {
      if (globalThis.navigator?.onLine === false) throw offline();
    };
    const connect = () => {
      online();
      globalThis.addEventListener?.('offline', disconnected);
      release.push(() =>
        globalThis.removeEventListener?.('offline', disconnected)
      );
    };
    const authorize = async (row: Candidate) => {
      target = row;
      validate();
      const { cloud } = row.destination;
      if (!cloud) return;
      connect();
      await session.request(async pending => {
        const ready = Promise.withResolvers<void>();
        release.push(
          native.watchRights(
            cloud.server,
            row.id,
            ready.resolve,
            invalidate,
            disconnected
          )
        );
        await abortable(pending, ready.promise);
        validate();
        await native.mayOpen(row, pending);
      });
      online();
      validate();
    };
    const create = async (draft: Creation) => {
      creating = draft;
      validate();
      if (draft.destination.cloud) {
        connect();
        await session.request(signal =>
          native.mayCreate(draft.destination, signal)
        );
        online();
        validate();
      }
      // The provider owns the commit once started. A caller may stop
      // waiting, but an uncertain result must never trigger a second create.
      writing.add(host);
      const commit = native.create(draft).finally(() => writing.delete(host));
      const result = await abortable(signal, commit);
      session.validate();
      native.checkCreation(draft.destination);
      return describe(result);
    };
    validate();
    const { id, name } = entry.manifest;
    return await act({
      native,
      current,
      review: { owner: { id, name }, signal },
      leave,
      validate,
      authorize,
      create,
    });
  } catch (error) {
    external?.throwIfAborted();
    session.validate();
    if (error instanceof PluginError) throw error;
    const code =
      error instanceof DOMException && error.name === 'QuotaExceededError'
        ? 'quota'
        : remoteError(error).code;
    throw new PluginError(code, 'The workspace action failed');
  } finally {
    clearTimeout(timer);
    for (const close of release.reverse())
      invoke(close, 'Workspace review cleanup failed');
    occupied.delete(host);
  }
}

/** A user-selected source has no callable navigation or creation operation.
 * Retain it synchronously while the picker still holds both identity checks. */
export function chooseWorkspaceSource<T>(
  context: AccessContext,
  input: Options,
  retain: (
    native: WorkspaceLifecycleAdapter,
    current: Candidate,
    source: Candidate
  ) => T
) {
  return operate(context, 'workspaces.cross', input, async operation => {
    const { native, current, review, validate, authorize } = operation;
    const rows = native.rows.filter(row => row.id !== current.id);
    if (!rows.length)
      throw new PluginError('not_found', 'No other workspace is available');
    const source = await native.review.choose(review, rows);
    review.signal.throwIfAborted();
    if (!source) return null;
    if (!rows.includes(source) || source.id === current.id) throw changed();
    await authorize(source);
    validate();
    return retain(native, current, source);
  });
}

export function workspaceLifecycleAPI(context: AccessContext) {
  return {
    choose(input: Options = {}) {
      return auditOperation(
        context.host,
        context.entry,
        'workspace',
        'choose',
        mark =>
          operate(
            context,
            'workspaces.open',
            input,
            async ({ native, current, review, validate, authorize }) => {
              const row = await native.review.choose(
                review,
                native.rows,
                current
              );
              review.signal.throwIfAborted();
              if (!row) return null;
              if (!native.rows.includes(row)) throw changed();
              mark(row.destination.cloud?.address, true);
              await authorize(row);
              validate();
              return describe(row);
            }
          )
      );
    },
    requestCreate(input: Options = {}) {
      return auditOperation(
        context.host,
        context.entry,
        'workspace',
        'create',
        mark =>
          operate(
            context,
            'workspaces.create',
            input,
            async ({ native, review, validate, create }) => {
              if (!native.eligible.length) throw unavailable();
              const draft = await native.review.draft(review, native.eligible);
              review.signal.throwIfAborted();
              if (!draft) return null;
              if (!validName(draft.name))
                throw new PluginError('invalid', 'Invalid workspace name');
              native.checkCreation(draft.destination);
              validate();
              if (draft.destination.cloud)
                mark(draft.destination.cloud.address);
              const approved = await native.review.create(review, draft);
              review.signal.throwIfAborted();
              if (approved) mark(undefined, true);
              return approved ? create(draft) : null;
            }
          )
      );
    },
    requestOpen(workspaceId: string, input: Options = {}) {
      return auditOperation(
        context.host,
        context.entry,
        'workspace',
        'open',
        async mark => {
          context.check('workspaces.open');
          if (!validId(workspaceId))
            throw new PluginError('invalid', 'Invalid workspace ID');
          return operate(
            context,
            'workspaces.open',
            input,
            async ({ native, current, review, authorize, validate, leave }) => {
              const row = native.rows.find(item => item.id === workspaceId);
              if (!row)
                throw new PluginError('not_found', 'Workspace unavailable');
              if (row.destination.cloud) mark(row.destination.cloud.address);
              if (row === current) {
                await authorize(row);
                validate();
                return { status: 'current' as const };
              }
              leave();
              const approved = await native.review.open(review, current, row);
              review.signal.throwIfAborted();
              if (!approved) return { status: 'cancelled' as const };
              mark(undefined, true);
              await authorize(row);
              leave();
              native.uncover();
              leave();
              native.jump(row);
              // Dispatch can immediately unmount the source. onDidOpen is the
              // signal that the native router actually mounted the destination.
              return { status: 'opening' as const };
            }
          );
        }
      );
    },
  };
}
