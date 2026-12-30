import { z } from 'zod';

import { failedAccess } from './access-audit';
import { recordAccess } from './access-audit-store';
import { type AccessContext, denied, openAccess } from './access-session';
import { stale } from './confirmed-change';
import { copyApprovedPage } from './cross-workspace-copy';
import type { DataContext } from './doc-handle';
import { docsAPI } from './docs-api';
import { parse, PluginError } from './errors';
import { nativePage } from './native-page';
import type { Options } from './plugin';
import { approvedText, scopedCall } from './scoped-notes-actions';
import { noteReview } from './scoped-notes-dialog';
import {
  beginScope,
  options,
  type ScopeOptions,
  type ScopeSession,
} from './scoped-notes-model';
import { scopeTarget } from './scoped-notes-target';
import { chooseWorkspaceSource } from './workspace-lifecycle';
import { workspaceLocation } from './workspace-lifecycle-dialog';

const crossOptions = options.extend({ copy: z.boolean().optional() });
export type CrossOptions = z.infer<typeof crossOptions>;
const read = ['notes.scoped', 'notes.read', 'workspaces.cross'] as const;
const copy = [
  'workspace.write',
  'notes.export',
  'notes.import',
  'storage',
] as const;

/** Keep the destination session bound to the live app. A second read-only
 * binding holds the chosen source. The SDK cannot provide either workspace
 * ID, obtain a binding or supply destination content. */
export async function requestCrossWorkspace(
  context: AccessContext,
  data: DataContext,
  nativeOptions: Options,
  raw: CrossOptions = {}
) {
  const input = parse(crossOptions, raw);
  const { host, entry } = context;
  const { binding } = host;
  const ws = binding.current;
  if (!ws) throw new PluginError('closed', 'Open a workspace first');
  const permissions = input.copy ? [...read, ...copy] : [...read];
  const activity = {
    kind: 'note-access',
    detail: 'selected',
    permissions,
  } as const;
  const audit = recordAccess(host, entry, { ...activity, status: 'started' });
  const factory = binding.workspaceLifecycle;
  let destination: ReturnType<typeof openAccess> | undefined;
  let lease: ScopeSession | undefined;
  let active = false;
  try {
    const current = openAccess(context, ws, permissions, input.signal, true);
    destination = current;
    const selected = await chooseWorkspaceSource(
      context,
      { signal: current.signal },
      (native, here, other) => {
        const held = native.retainSource(other, binding);
        try {
          const name = current.workspace.docCollection.meta?.name ?? '';
          const validate = () => {
            current.validate();
            if (
              binding.workspaceLifecycle !== factory ||
              binding.workspace !== current.workspace ||
              ws.id !== here.id ||
              here.id === other.id ||
              held.binding.current?.id !== other.id ||
              (current.workspace.docCollection.meta?.name ?? '') !== name
            )
              throw stale();
            native.checkRow(here);
            native.checkRow(other);
          };
          validate();
          const access = { ...context, reviewedSource: held.binding };
          const flow = beginScope(
            access,
            {
              signal: current.signal,
              scope: 'selected',
              actions: ['read'],
            },
            {
              review: {
                sourceSite: workspaceLocation(other.destination),
                destination: { id: here.id, label: name || here.name || '' },
                destinationSite: workspaceLocation(here.destination),
                destinationOrigin: here.destination.cloud?.address,
                copy: input.copy === true,
              },
              validate,
            }
          );
          lease = flow;
          flow.track(current.dispose);
          flow.track(held.dispose);
          if (
            flow.session.core.local !== !other.destination.cloud ||
            (other.destination.cloud &&
              flow.session.account?.id !== other.destination.cloud.accountId) ||
            current.core.local !== !here.destination.cloud ||
            (here.destination.cloud &&
              current.account?.id !== here.destination.cloud.accountId)
          )
            throw denied();
          flow.track(native.watch(validate, flow.close));
          flow.validate();
          return flow;
        } catch (error) {
          if (lease) lease.end();
          else held.dispose();
          throw error;
        }
      }
    );
    if (!selected) {
      audit({ status: 'cancelled' });
      return null;
    }
    const flow = selected;
    const required = new Map<string, typeof entry.manifest>();
    if (binding.policy) {
      const pending = Object.keys(entry.manifest.dependencies);
      for (const key of pending) {
        if (required.has(key)) continue;
        const provider = host.entries.get(key);
        if (!provider || provider.lifetime.disposed) throw denied();
        required.set(key, provider.manifest);
        pending.push(...Object.keys(provider.manifest.dependencies));
      }
    }
    await binding.policy?.source(
      flow.workspace,
      entry.manifest,
      flow.signal,
      flow.end,
      [...required.values()]
    );
    flow.validate();
    const target = scopeTarget(flow);
    if (!(await target.approve(nativeOptions.reviewNoteScope ?? noteReview))) {
      audit({ status: 'cancelled' });
      return null;
    }
    const source: DataContext = {
      ...data,
      binding: flow.session.binding,
      writer: false,
      mayWrite: () => false,
      authorizations: new WeakMap(),
      writers: new WeakMap(),
      files: new WeakMap(),
    };
    const open = nativePage(source, flow.access, docsAPI(source).get);
    const use = scopedCall(flow, target);
    const expiresAt = flow.accepted();
    flow.track(() =>
      recordAccess(host, entry, { ...activity, status: 'revoked' })
    );
    audit({ status: 'granted', approved: true });
    active = true;
    return Object.freeze({
      workspaceId: flow.ws.id,
      destinationWorkspaceId: ws.id,
      canRequestCopy: input.copy === true,
      signal: flow.signal,
      expiresAt,
      dispose: flow.end,
      list: target.list,
      async read(id: string, raw: ScopeOptions = {}) {
        const call = parse(options, raw);
        return use('read', id, call.signal, (signal, validate, title) =>
          open(flow.ws, id, { signal }, 'read', async page => {
            await page.authorize([], false);
            validate();
            return {
              workspaceId: flow.ws.id,
              id,
              title,
              ...approvedText(page.note.body),
            };
          })
        );
      },
      async requestCopy(id: string, raw: ScopeOptions = {}) {
        if (!input.copy) throw denied();
        const call = parse(options, raw);
        return use('read', id, call.signal, (signal, validate) =>
          open(flow.ws, id, { signal }, 'read', async page => {
            await page.authorize([], false);
            validate();
            return copyApprovedPage(
              flow,
              target,
              context,
              data,
              page,
              signal,
              nativeOptions.confirmChange
            );
          })
        );
      },
    });
  } catch (error) {
    audit({ status: failedAccess(error) });
    throw error;
  } finally {
    if (!active) {
      if (lease) lease.end();
      else destination?.dispose();
    }
  }
}
