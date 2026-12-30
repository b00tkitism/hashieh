import { z } from 'zod';

import { type AccessContext, denied, openAccess } from './access-session';
import { stale } from './confirmed-change';
import { PluginError } from './errors';
import { invoke, Signal } from './lifetime';
import type { Manifest } from './manifest';
import type { Entry } from './plugin';

export const scope = z.enum([
  'current',
  'selected',
  'folder',
  'collection',
  'workspace',
]);
const action = z.enum(['read', 'write', 'export', 'share', 'manage']);
export type NoteScope = z.infer<typeof scope>;
export type NoteAction = z.infer<typeof action>;
export const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
export type ScopeOptions = z.infer<typeof options>;
export const request = options.extend({
  scope,
  actions: z
    .array(action)
    .min(1)
    .max(5)
    .refine(
      values =>
        values.includes('read') && new Set(values).size === values.length
    ),
});
export type ScopeRequest = z.infer<typeof request>;
export const pageOptions = options.extend({
  after: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(50).default(20),
});

type Capability = Manifest['capabilities'][number];
export const required = {
  read: ['notes.scoped', 'notes.read'],
  write: ['workspace.write'],
  export: ['notes.export'],
  share: ['links.read', 'links.publish'],
  manage: ['members.read', 'grants.read', 'grants.manage'],
} as const satisfies Record<NoteAction, readonly Capability[]>;

export type NoteLabel = { id: string; label: string };
export type CrossReview = {
  sourceSite: string;
  destination: NoteLabel;
  destinationSite: string;
  destinationOrigin?: string;
  copy: boolean;
};
export type NotePanel = {
  cross?: CrossReview;
  owner: { id: string; name: string };
  signal: AbortSignal;
  workspace: NoteLabel;
  account?: NoteLabel;
  scope: NoteScope;
  actions: NoteAction[];
};
export type NoteChoices = {
  items: NoteLabel[];
  nextAfter?: string;
  signal?: AbortSignal;
  validate?: () => void;
  dispose?: () => void;
};
export type NotePicker = NotePanel & {
  load: (
    after: string | undefined,
    signal: AbortSignal
  ) => Promise<NoteChoices>;
};
export type NoteApproval = NotePanel & {
  target?: NoteLabel;
  notes: NoteLabel[];
  sample: boolean;
};
export type ScopeReview = {
  select: (question: NotePicker) => Promise<NoteLabel[] | null>;
  approve: (question: NoteApproval) => Promise<boolean>;
};

const duration = 15 * 60_000;
const reviewLimit = 120_000;
export const tooMany = () =>
  new PluginError('limit', 'Choose a smaller note selection');
export const noScope = () =>
  new PluginError('permission_denied', 'Note is outside the approved scope');
const expired = () => new PluginError('closed', 'Note approval ended');

type Lease = {
  source?: NoteLabel;
  cross?: CrossReview;
  scope: NoteScope;
  actions: NoteAction[];
  expiresAt: number;
  end: () => void;
};
type Active = { lease?: Lease; changed: Signal<void> };
const registry = new WeakMap<Entry, Active>();
export function activeScope(entry: Entry) {
  const found = registry.get(entry);
  if (found) return found;
  const state: Active = { changed: new Signal<void>() };
  registry.set(entry, state);
  return state;
}

/** One revocable lease for the current host installation and user. Calls
 * through a stale handle never acquire a later grant by accident. */
export function beginScope(
  access: AccessContext,
  input: ScopeRequest,
  other?: { review: CrossReview; validate: () => void }
) {
  const { entry, host } = access;
  const binding = access.reviewedSource ?? host.binding;
  const state = activeScope(entry);
  if (state.lease)
    throw new PluginError('busy', 'End the previous approval first');
  const ws = binding.current;
  if (!ws) throw new PluginError('closed', 'Open a workspace first');
  const stop = new AbortController();
  const external = input.signal
    ? AbortSignal.any([stop.signal, input.signal])
    : stop.signal;
  const permissions = [
    ...new Set(input.actions.flatMap(name => [...required[name]])),
  ];
  const session = openAccess(access, ws, permissions, external, true);
  const { signal, workspace, account, core } = session;
  const { id, name } = entry.manifest;
  let title: string | undefined;
  const captureWorkspace = () => {
    title = workspace.docCollection.meta?.name ?? '';
    panel.workspace.label = title;
  };
  const panel: NotePanel = {
    cross: other?.review,
    scope: input.scope,
    actions: [...input.actions],
    owner: { id, name },
    signal,
    workspace: { id: workspace.id, label: '' },
    ...(account && { account: { id: account.id, label: account.name } }),
  };
  const cleanups: (() => void)[] = [];
  let expiresAt = 0;
  let live = false;
  let ended = false;
  const track = (off: () => void) => {
    if (ended) off();
    else cleanups.push(off);
  };
  const close = (reason: Error = expired()) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
    stop.abort(reason);
    session.dispose();
    for (const off of cleanups.splice(0).reverse())
      invoke(off, 'Note scope cleanup failed');
    if (state.lease?.end === end) {
      state.lease = undefined;
      state.changed.emit();
    }
  };
  const end = () => close();
  let timer = setTimeout(
    () => close(new PluginError('timeout', 'Note approval expired')),
    reviewLimit
  );
  signal.addEventListener('abort', end, { once: true });
  const active = binding.activeDocId;
  const validate = () => {
    session.validate();
    other?.validate();
    if (
      ended ||
      signal.aborted ||
      host.isShared ||
      binding.workspace !== workspace ||
      host.entries.get(id) !== entry
    )
      throw expired();
    if (live && Date.now() >= expiresAt) {
      close();
      throw expired();
    }
    if (input.scope === 'current' && binding.activeDocId !== active)
      throw stale();
    if (
      !live &&
      title !== undefined &&
      (workspace.docCollection.meta?.name ?? '') !== title
    )
      throw stale();
    if (!core.local && globalThis.navigator?.onLine === false)
      throw new PluginError('offline', 'Reconnect to confirm note access');
  };
  const accepted = () => {
    validate();
    if (live || state.lease) throw stale();
    clearTimeout(timer);
    expiresAt = Date.now() + duration;
    live = true;
    timer = setTimeout(end, duration);
    state.lease = {
      cross: other?.review,
      source: other ? { ...panel.workspace } : undefined,
      scope: input.scope,
      actions: [...input.actions],
      expiresAt,
      end,
    };
    state.changed.emit();
    validate();
    return expiresAt;
  };
  try {
    if (input.scope === 'current') {
      if (!active) throw new PluginError('not_found', 'Open a note first');
      track(binding.activeChanged.subscribe(end));
    }
    if (!core.local) {
      const offline = () =>
        close(new PluginError('offline', 'Reconnect to confirm note access'));
      globalThis.addEventListener?.('offline', offline);
      track(() => globalThis.removeEventListener?.('offline', offline));
    }
    const owner = host.dataAccount;
    track(
      host.updates.subscribe(() => {
        if (host.dataAccount !== owner || entry.lifetime.signal.aborted)
          close(denied());
      })
    );
    validate();
    return {
      access,
      session,
      signal,
      workspace,
      ws: { id: workspace.id },
      panel,
      input,
      active,
      track,
      validate,
      accepted,
      captureWorkspace,
      end,
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
export type ScopeSession = ReturnType<typeof beginScope>;
