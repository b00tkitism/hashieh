import { I18n } from '@affine/i18n';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { stale } from './confirmed-change';
import { documentCatalog } from './doc-catalog';
import { readableSubset } from './doc-visibility';
import { services } from './doc-writes';
import { PluginError } from './errors';
import { abortable, invoke } from './lifetime';
import { readyMetadata, requireWorkspace } from './metadata-session';
import { activeMember, peopleAPI } from './people-picker';
import { validId } from './reviewed-note';
import type { ControlSelection, SharedTargets } from './shared-controls';
import { type ControlPage, pickTarget } from './shared-controls-picker';

const size = 12;
const clean = (value: string) =>
  value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim();
const missing = () => new PluginError('not_found', 'Selection unavailable');
const choosing = new WeakSet<AccessContext['host']>();

/** One small page while browsing or just the chosen note after selection.
 * Start document observers before requesting any titles. The catalog alone
 * cannot authorize a row after the next synchronization or change of role. */
export async function guardedNoteLabels(
  context: AccessContext,
  session: AccessSession,
  ids: string[],
  caller: AbortSignal
) {
  const { core, workspace, binding } = session;
  if (binding !== (context.reviewedSource ?? context.host.binding))
    throw denied();
  const end = new AbortController();
  const stops: Array<() => void> = [];
  const last = new Map(
    ids.map(id => [id, binding.access?.known(workspace, id).read === 'allowed'])
  );
  const labels = new Map<string, string>();
  const dispose = () => {
    if (end.signal.aborted) return;
    end.abort(stale());
    for (const stop of stops.splice(0).reverse())
      invoke(stop, 'Picker cleanup failed');
  };
  const track = (stop: () => void) => {
    if (end.signal.aborted) stop();
    else stops.push(stop);
  };
  const signal = AbortSignal.any([end.signal, session.signal]);
  const during = AbortSignal.any([signal, caller]);
  const title = (id: string) => {
    const meta = workspace.docCollection.meta?.getDocMeta(id);
    const read = binding.access?.known(workspace, id).read;
    if (
      !meta ||
      meta.trash ||
      !binding.hasDocument(id) ||
      read === 'denied' ||
      (last.get(id) && read !== 'allowed')
    )
      throw missing();
    last.set(id, read === 'allowed');
    return clean(meta.title ?? '') || I18n.Untitled();
  };
  const validate = () => {
    session.validate();
    signal.throwIfAborted();
    for (const id of ids) {
      const label = title(id);
      if (labels.has(id) && label !== labels.get(id)) throw stale();
    }
  };
  const refresh = () => {
    try {
      validate();
    } catch {
      dispose();
    }
  };
  try {
    during.throwIfAborted();
    session.signal.addEventListener('abort', dispose, { once: true });
    track(() => session.signal.removeEventListener('abort', dispose));
    track(binding.accessChanged.subscribe(refresh));
    track(
      binding.changes.subscribe(change => {
        if (!last.has(change.docId)) return;
        if (
          [
            'created',
            'restored',
            'access',
            'deleted',
            'replaced',
            'trashed',
          ].includes(change.kind)
        )
          dispose();
        else refresh();
      })
    );
    if (!core.local && ids.length)
      await abortable(
        during,
        session.request(async () =>
          Promise.all(
            ids.map(
              id =>
                new Promise<void>(ready => {
                  track(
                    core.access.watchDocumentAccess(
                      id,
                      dispose,
                      dispose,
                      dispose,
                      false,
                      ready
                    )
                  );
                })
            )
          )
        )
      );
    during.throwIfAborted();
    const docs = services({ binding }, workspace);
    await abortable(during, readyMetadata(session, docs, 5000));
    await abortable(during, requireWorkspace(session));
    const visible = await abortable(during, readableSubset(session, ids));
    if (ids.some(id => !visible.has(id))) throw missing();
    await abortable(during, readyMetadata(session, docs, 0));
    during.throwIfAborted();
    validate();
    const items = ids.map(id => {
      const label = title(id);
      labels.set(id, label);
      return { id, label };
    });
    return { items, signal, validate, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function sharedTargets(context: AccessContext): SharedTargets {
  const { host, entry } = context;
  return (kind, ws) => {
    const member = kind === 'person';
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      [member ? 'members.read' : 'notes.read'],
      end.signal,
      !member
    );
    const { core, signal } = session;
    const target = { id: session.workspace.id };
    let connection: Promise<void> | undefined;
    let stop: (() => void) | undefined;
    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      signal.removeEventListener('abort', dispose);
      globalThis.removeEventListener?.('offline', dispose);
      end.abort(stale());
      stop?.();
      session.dispose();
    };
    signal.addEventListener('abort', dispose, { once: true });
    const validate = () => {
      session.validate();
      if (host.isShared || host.binding.workspace !== session.workspace)
        throw denied();
    };
    const prepare = async (caller: AbortSignal) => {
      validate();
      caller.throwIfAborted();
      if (core.local) return;
      if (!connection) {
        globalThis.addEventListener?.('offline', dispose);
        connection = session.request(
          async () =>
            new Promise<void>(ready => {
              const off = core.access.watchAccess(
                'workspace.members.changed',
                dispose,
                dispose,
                {
                  ready,
                  offline: dispose,
                  quotaChanged: () => {},
                }
              );
              if (disposed) off();
              else stop = off;
            })
        );
        connection.catch(dispose);
      }
      await abortable(caller, connection);
      validate();
      if (!member) return;
      const { access } = scoped(
        session,
        await abortable(caller, session.request(core.access.workspace))
      );
      if (
        access?.permissions?.Workspace_Read !== true ||
        access.permissions.Workspace_Users_Read !== true
      )
        throw denied();
      validate();
    };
    const resolve = async (
      id: string,
      caller: AbortSignal
    ): Promise<ControlSelection> => {
      if (!validId(id) || (!member && id === target.id))
        throw new PluginError('invalid', 'Expected a target ID');
      await prepare(caller);
      if (member) {
        const person = await abortable(caller, activeMember(session, id));
        await prepare(caller);
        if (!person) throw missing();
        return { id, label: clean(person.name) || person.id, validate };
      }
      const page = await guardedNoteLabels(context, session, [id], caller);
      try {
        caller.throwIfAborted();
        page.validate?.();
        return {
          ...page.items[0],
          signal: page.signal,
          validate: page.validate,
          dispose: page.dispose,
        };
      } catch (error) {
        page.dispose?.();
        throw error;
      }
    };
    const load = async (
      query: string,
      after: string | undefined,
      caller: AbortSignal
    ): Promise<ControlPage> => {
      await prepare(caller);
      if (member) {
        const page = await peopleAPI(context).search(target, {
          query,
          after,
          limit: size,
          signal: caller,
        });
        await prepare(caller);
        return {
          items: page.items.map(person => ({
            id: person.id,
            label: clean(person.name) || person.id,
          })),
          nextAfter: page.nextAfter,
          validate,
        };
      }
      const page = await documentCatalog(context)(target, {
        after,
        limit: size,
        signal: caller,
      });
      caller.throwIfAborted();
      if (page.status !== 'ready') throw unavailable();
      const guarded = await guardedNoteLabels(
        context,
        session,
        page.items.map(row => row.id),
        caller
      );
      return { ...guarded, nextAfter: page.nextAfter };
    };
    const choose = async (caller: AbortSignal) => {
      if (choosing.has(host))
        throw new PluginError('busy', 'Another picker is open');
      choosing.add(host);
      try {
        await prepare(caller);
        const { id, name } = entry.manifest;
        return await pickTarget({
          member,
          owner: { id, name },
          signal: AbortSignal.any([caller, signal]),
          load,
          resolve,
        });
      } finally {
        choosing.delete(host);
      }
    };
    return { signal, resolve, choose, dispose };
  };
}
