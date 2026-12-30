import { failedAccess } from './access-audit';
import { recordAccess } from './access-audit-store';
import { type AccessContext, denied } from './access-session';
import {
  type CrossOptions,
  requestCrossWorkspace,
} from './cross-workspace-notes';
import type { DataContext } from './doc-handle';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import type { Entry, Options } from './plugin';
import { scopedActions } from './scoped-notes-actions';
import { noteReview } from './scoped-notes-dialog';
import {
  activeScope,
  beginScope,
  request,
  required,
  type ScopeRequest,
} from './scoped-notes-model';
import { scopeTarget } from './scoped-notes-target';
import { features } from './sdk-version';

const choosing = new WeakSet<Host>();

async function requestNotes(
  access: AccessContext,
  data: DataContext,
  options: Options,
  raw: ScopeRequest
) {
  const input = parse(request, raw);
  const { host, entry } = access;
  const permissions = [
    ...new Set(input.actions.flatMap(action => [...required[action]])),
  ];
  const activity = {
    kind: 'note-access',
    detail: input.scope,
    permissions,
  } as const;
  const audit = recordAccess(host, entry, { ...activity, status: 'started' });
  let flow: ReturnType<typeof beginScope> | undefined;
  let active = false;
  try {
    flow = beginScope(access, input);
    const target = scopeTarget(flow);
    if (!(await target.approve(options.reviewNoteScope ?? noteReview))) {
      audit({ status: 'cancelled' });
      return null;
    }
    const actions = scopedActions(flow, target, data, options);
    const expiresAt = flow.accepted();
    flow.track(() =>
      recordAccess(host, entry, { ...activity, status: 'revoked' })
    );
    audit({ status: 'granted', approved: true });
    active = true;
    return Object.freeze({
      ...actions,
      scope: input.scope,
      actions: Object.freeze([...input.actions]),
      workspaceId: flow.ws.id,
      expiresAt,
      signal: flow.signal,
      dispose: flow.end,
    });
  } catch (error) {
    audit({ status: failedAccess(error) });
    throw error;
  } finally {
    if (!active) flow?.end();
  }
}

/** A separate trusted in-page API. Do not construct a broad PluginContext or
 * hand a command any caller-supplied arguments, handles or private services. */
export function scopedContext(host: Host, entry: Entry, options: Options) {
  const { manifest, lifetime, installation } = entry;
  const { id, version } = manifest;
  const check = (name?: string) => {
    lifetime.assertActive();
    if (
      host.entries.get(id) !== entry ||
      entry.lifetime !== lifetime ||
      entry.installation !== installation ||
      options.storage.getItem('installation:' + id) !== installation ||
      host.ai.isRunning()
    )
      throw denied();
    if (name) {
      if (host.isShared) throw denied();
      host.grants.check(entry, name);
    }
  };
  const access: AccessContext = { host, entry, check };
  const choose = async <T>(run: () => Promise<T>) => {
    check();
    if (choosing.has(host) || activeScope(entry).lease)
      throw new PluginError('busy', 'Finish the current note selection');
    choosing.add(host);
    try {
      return await run();
    } finally {
      choosing.delete(host);
    }
  };
  const data: DataContext = {
    binding: host.binding,
    id,
    lifetime,
    check,
    writer: manifest.capabilities.includes('workspace.write'),
    mayWrite: () =>
      host.grants.has(entry, 'workspace.write') &&
      host.grants.has(entry, 'notes.scoped'),
    watchGrants: changed => host.grants.watch(entry, changed),
    authorizations: new WeakMap(),
    writers: new WeakMap(),
    files: new WeakMap(),
  };
  return Object.freeze({
    plugin: Object.freeze({ id, version }),
    signal: lifetime.signal,
    env: Object.freeze({
      platform: options.platform,
      supports: (name: string) =>
        features.has(name) && !host.featureOverrides.unsupported?.has(name),
    }),
    commands: Object.freeze({
      register(command: string, run: () => unknown) {
        check();
        if (typeof run !== 'function')
          throw new PluginError('invalid', 'Expected a command handler');
        return host.registerHandler(entry, command, () => {
          check();
          return run();
        });
      },
    }),
    permissions: Object.freeze({
      has(name: string) {
        check();
        return (
          !host.isShared &&
          manifest.capabilities.some(grant => grant === name) &&
          host.grants.has(entry, name)
        );
      },
    }),
    scopedNotes: Object.freeze({
      request: (input: ScopeRequest) =>
        choose(() => requestNotes(access, data, options, input)),
      requestFromWorkspace: (input?: CrossOptions) =>
        choose(() => requestCrossWorkspace(access, data, options, input)),
    }),
  });
}
