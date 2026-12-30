import { I18n } from '@affine/i18n';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { missingLink } from './backlink-source';
import type { Backlink, BacklinkPage } from './backlinks';
import { parse, PluginError } from './errors';
import { abortable, bounded } from './lifetime';
import { isDenied } from './read-permission';
import { checkId } from './reviewed-note';
import { ui } from './ui';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const active = new WeakSet<object>();

/** One panel per host. Only its current page is retained. Close on an
 * account, access or connection change, including during navigation. */
export function showBacklinks(
  context: AccessContext,
  actions: {
    page: (
      ws: WorkspaceInfo,
      target: string,
      opts: { signal: AbortSignal; after?: string }
    ) => Promise<BacklinkPage>;
    open: (
      ws: WorkspaceInfo,
      target: string,
      item: Backlink,
      opts: { signal: AbortSignal }
    ) => Promise<void>;
    allowed: (
      session: AccessSession,
      target: string,
      ids: string[]
    ) => Promise<Set<string>>;
  }
) {
  const { host, entry } = context;
  const { binding } = host;
  return async (
    ws: WorkspaceInfo,
    target: string,
    opts: z.infer<typeof options> = {}
  ) => {
    checkId(ws, target);
    const external = parse(options, opts).signal;
    if (active.has(host))
      throw new PluginError('busy', 'Backlinks are already open');
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      ['notes.read'],
      external ? AbortSignal.any([external, end.signal]) : end.signal,
      true
    );
    const { signal, core } = session;
    const offline = () =>
      end.abort(new PluginError('offline', 'Reconnect to view backlinks'));
    const changed = () => end.abort(missingLink());
    const refuse = () => end.abort(denied());
    const result = Promise.withResolvers<'opened' | 'cancelled'>();
    let subscription: (() => void) | undefined;
    let close: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watched = new Map<string, () => void>();
    active.add(host);
    function check() {
      for (const id of watched.keys()) {
        if (
          !binding.hasDocument(id) ||
          isDenied(binding, session.workspace, id)
        )
          return refuse();
      }
    }
    function follow(ids: string[]) {
      const current = new Set([target, ...ids]);
      for (const [id, stop] of watched) {
        if (!current.has(id)) {
          stop();
          watched.delete(id);
        }
      }
      for (const id of current) {
        if (!watched.has(id))
          watched.set(id, binding.access?.watch(id) ?? (() => {}));
      }
      check();
      session.validate();
    }
    async function refresh() {
      const ids = [...watched.keys()];
      const permitted = await actions.allowed(session, target, ids);
      session.validate();
      if (ids.some(id => !permitted.has(id))) return refuse();
      check();
      if (!signal.aborted)
        timer = setTimeout(() => {
          refresh().catch(error => end.abort(error));
        }, 15000);
    }
    const offChanges = binding.changes.subscribe(({ docId }) => {
      if (watched.has(docId)) check();
    });
    const offAccess = binding.accessChanged.subscribe(check);
    try {
      if (!binding.backlinkViewer) throw unavailable();
      if (!core.local) {
        globalThis.addEventListener?.('offline', offline);
        await session.request(
          () =>
            new Promise<void>(ready => {
              subscription = core.access.watchAccess(
                'workspace.members.changed',
                changed,
                refuse,
                { ready, offline }
              );
            })
        );
      }
      const viewer = await abortable(signal, bounded(binding.backlinkViewer));
      session.validate();
      follow([]);
      const panel = ui(entry.lifetime).openPanel(
        I18n['com.affine.page-properties.backlinks'](),
        (el, dialog) => {
          const view = viewer(el);
          const pending = AbortSignal.any([signal, dialog.signal]);
          let working = false;
          async function request(link?: Backlink, after?: string) {
            if (working || pending.aborted) return;
            working = true;
            try {
              session.validate();
              view.render({ page: 'loading', open, load });
              if (link) {
                await actions.open(ws, target, link, { signal: pending });
                if (!pending.aborted) result.resolve('opened');
                return;
              }
              const next = await actions.page(ws, target, {
                signal: pending,
                after,
              });
              if (pending.aborted) return;
              follow(next.items.map(x => x.docId));
              view.render({ page: next, open, load });
            } catch (error) {
              if (pending.aborted) return;
              if (error instanceof PluginError && error.code === 'stale') {
                follow([]);
                view.render({ page: 'stale', open, load });
              } else end.abort(error);
            } finally {
              working = false;
            }
          }
          function open(item: Backlink) {
            request(item).catch(error => end.abort(error));
          }
          function load(after?: string) {
            request(undefined, after).catch(error => end.abort(error));
          }
          load();
          return {
            dispose: () => {
              view.dispose();
              result.resolve('cancelled');
            },
          };
        },
        { presentation: 'auto' }
      );
      close = panel.close;
      signal.addEventListener('abort', close, { once: true });
      if (!core.local)
        timer = setTimeout(() => {
          refresh().catch(error => end.abort(error));
        }, 15000);
      const choice = await abortable(signal, result.promise);
      session.validate();
      return choice;
    } finally {
      if (close) signal.removeEventListener('abort', close);
      end.abort();
      close?.();
      clearTimeout(timer);
      globalThis.removeEventListener?.('offline', offline);
      offAccess();
      offChanges();
      for (const stop of watched.values()) stop();
      subscription?.();
      session.dispose();
      active.delete(host);
    }
  };
}
