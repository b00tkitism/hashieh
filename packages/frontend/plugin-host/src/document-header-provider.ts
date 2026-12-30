import { I18n } from '@affine/i18n';
import { z } from 'zod';

import { scoped } from './access-control';
import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { readableSubset } from './doc-visibility';
import { parse, PluginError } from './errors';
import { abortable, bounded, type Signal } from './lifetime';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';

type Target = { workspaceId: string; docId: string; readOnly: boolean };
const key = z.string().regex(/^[A-Za-z][\w.-]{0,63}$/);
const clean = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u;
const label = z
  .string()
  .min(1)
  .max(100)
  .refine(value => !!value.trim() && !clean.test(value));
const indicator = z
  .object({
    label,
    tone: z.enum(['neutral', 'positive', 'warning', 'critical']).optional(),
  })
  .strict();
const control = z
  .object({
    id: key,
    label,
    pressed: z.boolean().optional(),
    disabled: z.boolean().optional(),
    write: z.boolean().optional(),
  })
  .strict();
const contents = z
  .object({
    breadcrumbs: z.array(z.string().refine(validId)).max(4).optional(),
    indicator: indicator.optional(),
    controls: z.array(control).max(4).optional(),
  })
  .strict();
type Content = {
  breadcrumbs?: readonly string[];
  indicator?: z.infer<typeof indicator>;
  controls?: readonly z.infer<typeof control>[];
};
type Response = Content | undefined | null;
type Provide = (
  target: Target,
  signal: AbortSignal
) => Response | Promise<Response>;
type Run = (
  target: Target,
  id: string,
  signal: AbortSignal
) => void | Promise<void>;
export const headerProvider = z
  .object({
    id: key,
    provide: z.custom<Provide>(fn => typeof fn === 'function'),
    run: z.custom<Run>(fn => typeof fn === 'function').optional(),
  })
  .strict();
export type HeaderProvider = z.infer<typeof headerProvider>;
export type HeaderSource = {
  context: AccessContext;
  key: string;
  provider: HeaderProvider;
  signal: AbortSignal;
  refresh: Signal<void>;
};
type Action = () => Promise<void>;
export type HeaderItem = {
  key: string;
  owner: string;
  busy: boolean;
  indicator?: z.infer<typeof indicator>;
  breadcrumbs: { docId: string; title: string; open: Action }[];
  controls: {
    id: string;
    label: string;
    pressed?: boolean;
    disabled: boolean;
    run: Action;
  }[];
};

function readContent(raw: Response, docId: string, run?: Run) {
  const value = parse(contents, raw ?? {});
  const actions = value.controls ?? [];
  const path = value.breadcrumbs ?? [];
  if (
    (actions.length && !run) ||
    new Set(actions.map(x => x.id)).size !== actions.length ||
    new Set(path).size !== path.length ||
    path.includes(docId)
  )
    throw new PluginError(
      'invalid',
      'Invalid document header controls or path'
    );
  return { indicator: value.indicator, actions, path };
}

type Lifetime = {
  signal: AbortSignal;
  invalidate: (withdraw: boolean, reconnect?: boolean) => void;
  invoke: (action: Action) => Promise<void>;
  ready: () => void;
};

// Each mounted contribution owns a single account-bound lifetime. Keep
// subscriptions active until its replacement has passed the same checks.
export async function provideDocumentHeader(
  source: HeaderSource,
  docId: string,
  life: Lifetime
): Promise<HeaderItem | undefined> {
  const { context, provider } = source;
  const { host, entry } = context;
  const { binding } = host;
  const workspaceId = binding.workspace?.id;
  if (
    !workspaceId ||
    !validId(docId) ||
    binding.activeDocId !== docId ||
    !binding.hasDocument(docId)
  )
    return;
  const session = openAccess(
    context,
    { id: workspaceId },
    ['notes.read'],
    life.signal,
    true
  );
  const { workspace, core, signal } = session;
  const close = () => life.invalidate(true);
  const disconnected = () => life.invalidate(true, true);
  const stops: (() => void)[] = [];
  let generation = 0;
  let closed = false;
  const release = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', ended);
    while (stops.length) stops.pop()?.();
    session.dispose();
  };
  function ended() {
    release();
    if (!life.signal.aborted) close();
  }
  signal.addEventListener('abort', ended, { once: true });
  const visible = (id: string) =>
    binding.hasDocument(id) &&
    !isDenied(binding, workspace, id) &&
    !!workspace.docCollection.meta?.getDocMeta(id) &&
    !workspace.docCollection.meta.getDocMeta(id)?.trash;
  const check = () => {
    session.validate();
    if (
      closed ||
      binding.activeDocId !== docId ||
      binding.workspace !== workspace ||
      host.entries.get(entry.manifest.id) !== entry ||
      !isEnabled(entry.status) ||
      !visible(docId)
    )
      throw denied();
  };
  const allowed = async (ids: string[]) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      check();
      const start = generation;
      if (!core.local) {
        const { access: snapshot } = scoped(
          session,
          await session.request(core.access.workspace)
        );
        if (
          !['Owner', 'Admin', 'Collaborator', 'External'].includes(
            snapshot?.role
          ) ||
          snapshot.permissions?.Workspace_Read !== true ||
          snapshot.permissions?.Workspace_Sync !== true
        )
          throw denied();
      }
      const result = await readableSubset(session, ids);
      check();
      if (start !== generation) continue;
      if (!result.has(docId)) throw denied();
      return result;
    }
    throw unavailable();
  };
  const watched = new Set<string>();
  let writing = false;
  let quota = 0;
  let checkingQuota = false;
  const refreshQuota = async () => {
    if (closed || checkingQuota) return;
    checkingQuota = true;
    try {
      for (let attempt = 0; attempt < 4; attempt++) {
        const start = quota;
        check();
        if (writing) {
          const permit = await session.request(async () =>
            binding.permission?.(workspace, 'Doc_Update', docId, 'fresh')
          );
          if (permit !== true) throw denied();
        }
        const ids = [...watched];
        const latest = await allowed(ids);
        if (start !== quota) continue;
        if (!ids.every(id => latest.has(id) && visible(id))) throw denied();
        return;
      }
      throw unavailable();
    } finally {
      checkingQuota = false;
    }
  };
  const quotaChanged = () => {
    generation++;
    quota++;
    queueMicrotask(() => {
      refreshQuota().catch(() => {
        if (!closed) close();
      });
    });
  };
  function track(stop: () => void) {
    if (closed) stop();
    else stops.push(stop);
  }
  const known = new Set<string>();
  const watch = async (ids: string[]) => {
    check();
    const added = ids.filter(id => !watched.has(id));
    for (const id of added) {
      watched.add(id);
      if (binding.access?.known(workspace, id).read === 'allowed')
        known.add(id);
    }
    if (!core.local && added.length) {
      await session.request(async () => {
        const waits = added.map(
          id =>
            new Promise<void>(ready => {
              check();
              track(
                core.access.watchDocumentAccess(
                  id,
                  close,
                  disconnected,
                  disconnected,
                  false,
                  ready
                )
              );
            })
        );
        if (added.includes(docId))
          waits.push(
            new Promise<void>(ready => {
              check();
              track(
                core.access.watchAccess(
                  'workspace.members.changed',
                  close,
                  disconnected,
                  { ready, offline: disconnected, quotaChanged }
                )
              );
            })
          );
        await Promise.all(waits);
      });
    }
    check();
  };
  const readOnly = () => {
    const doc = workspace.docCollection.docs.get(docId);
    return (
      binding.readOnly ||
      binding.access?.known(workspace, docId).write === 'denied' ||
      !!(doc && binding.editor?.(doc.spaceDoc)?.store.readonly)
    );
  };
  const write = () => !readOnly() && host.grants.has(entry, 'workspace.write');
  const currentTitle = (id: string) => {
    const text = workspace.docCollection.meta?.getDocMeta(id)?.title;
    if (typeof text !== 'string' || text.length > 4096 || clean.test(text))
      return;
    return text.trim() || I18n.Untitled();
  };

  try {
    check();
    const before = readOnly();
    stops.push(
      binding.accessChanged.subscribe(() => {
        generation++;
        if (
          before !== readOnly() ||
          !visible(docId) ||
          [...watched].some(id => {
            if (!visible(id)) return true;
            if (binding.access?.known(workspace, id).read === 'allowed')
              known.add(id);
            else if (known.has(id)) return true;
            return false;
          })
        )
          close();
      })
    );
    stops.push(
      binding.changes.subscribe(change => {
        if (change.docId === docId || watched.has(change.docId)) {
          if (
            ['access', 'deleted', 'replaced', 'trashed'].includes(
              change.kind
            ) ||
            !visible(change.docId)
          )
            close();
          else if (change.docId === docId || change.kind === 'metadata')
            life.invalidate(false);
        }
      })
    );
    await watch([docId]);
    await allowed([docId]);
    check();
    const target: Target = { workspaceId, docId, readOnly: before };
    const response = await bounded(
      () =>
        abortable(
          signal,
          Promise.resolve(provider.provide({ ...target }, signal))
        ),
      5000
    );
    check();
    const { actions, path, indicator } = readContent(
      response,
      docId,
      provider.run
    );
    const permitted = path.length
      ? await allowed([docId, ...path])
      : new Set<string>();
    await watch(path.filter(id => permitted.has(id) && visible(id)));
    const current = await allowed([docId, ...path]);
    check();
    const breadcrumbs: HeaderItem['breadcrumbs'] = [];
    for (const id of path) {
      const title =
        watched.has(id) && current.has(id) && visible(id)
          ? currentTitle(id)
          : undefined;
      if (!title) continue;
      breadcrumbs.push({
        docId: id,
        title,
        open: () =>
          life.invoke(async () => {
            const allowedIds = await allowed([docId, id]);
            life.ready();
            check();
            if (
              !allowedIds.has(id) ||
              !visible(id) ||
              currentTitle(id) !== title ||
              !binding.openDoc
            )
              throw denied();
            binding.openDoc(id);
          }),
      });
    }
    const controls: HeaderItem['controls'] = actions.map(action => {
      const disabled = !!action.disabled || (!!action.write && !write());
      return {
        id: action.id,
        label: action.label,
        pressed: action.pressed,
        disabled,
        run: () =>
          life.invoke(async () => {
            check();
            const run = provider.run;
            if (!run || disabled) throw denied();
            const stop = new AbortController();
            const pending = AbortSignal.any([
              signal,
              stop.signal,
              ...(action.write
                ? [host.grants.signal(entry, 'workspace.write')]
                : []),
            ]);
            try {
              writing = !!action.write;
              if (action.write) {
                context.check('workspace.write');
                if (!write()) throw denied();
                const request = async () =>
                  binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
                const permit = core.local
                  ? await bounded(() => abortable(pending, request()))
                  : await session.request(request);
                if (permit !== true) throw denied();
              }
              await allowed([docId]);
              life.ready();
              pending.throwIfAborted();
              check();
              if (
                action.write &&
                (!write() ||
                  (binding.access &&
                    binding.access.known(workspace, docId).write !== 'allowed'))
              )
                throw denied();
              await bounded(() =>
                abortable(
                  pending,
                  Promise.resolve(run({ ...target }, action.id, pending))
                )
              );
            } finally {
              writing = false;
              stop.abort();
            }
          }),
      };
    });
    if (!indicator && !breadcrumbs.length && !controls.length) return;
    return {
      key: source.key,
      owner: entry.manifest.name,
      indicator,
      breadcrumbs,
      controls,
      busy: false,
    };
  } catch (error) {
    release();
    throw error;
  }
}
