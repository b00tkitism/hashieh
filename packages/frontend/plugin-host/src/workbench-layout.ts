import { I18n } from '@affine/i18n';
import { z } from 'zod';

import { type AccessContext, revisionScope } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import {
  expired,
  type LayoutCheck,
  route,
  unavailable,
  withLayout,
} from './workbench-layout-access';
import type {
  Layout,
  LayoutOperation,
  NativeLayout,
  NativePane,
} from './workbench-layout-types';
import type { WorkspaceInfo } from './workspace';

const key = z.string().min(1).max(128);
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
type Options = z.infer<typeof options>;
const version = { version: key };
const pane = { ...version, paneId: key };
const tab = { ...version, tabId: key };
const operation = z.discriminatedUnion('action', [
  z.object({ ...pane, action: z.literal('focusPane') }).strict(),
  z.object({ ...pane, action: z.literal('split') }).strict(),
  z
    .object({ ...pane, action: z.literal('movePane'), before: key.nullable() })
    .strict(),
  z
    .object({
      ...pane,
      action: z.literal('resize'),
      fraction: z.number().min(0.2).max(0.8),
    })
    .strict(),
  z.object({ ...pane, action: z.literal('closePane') }).strict(),
  z.object({ ...tab, action: z.literal('focusTab') }).strict(),
  z
    .object({ ...tab, action: z.literal('moveTab'), before: key.nullable() })
    .strict(),
  z.object({ ...tab, action: z.literal('closeTab') }).strict(),
]);
type Operation = z.infer<typeof operation>;
const bad = () => new PluginError('invalid', 'Invalid workbench target');

function project(native: NativeLayout): Layout {
  return {
    version: crypto.randomUUID(),
    desktop: native.desktop,
    tabs: native.tabs.map(tab => ({
      id: crypto.randomUUID(),
      active: tab.active,
      pinned: tab.pinned,
      panes: tab.panes.map(pane => {
        const target = route(pane);
        if (!target) throw unavailable();
        return {
          id: crypto.randomUUID(),
          ...target,
          active: pane.active,
          ...(pane.fraction !== undefined && { fraction: pane.fraction }),
        };
      }),
    })),
  };
}
function prepare(
  native: NativeLayout,
  layout: Layout,
  command: Operation
): {
  action: LayoutOperation;
  close?: { target: 'tab' | 'pane'; tab: number; panes: NativePane[] };
} {
  if (!layout.desktop) throw unavailable();
  const active = native.tabs.findIndex(tab => tab.active);
  if (active < 0) throw unavailable();
  const tab = native.tabs[active];
  if ('tabId' in command) {
    const index = layout.tabs.findIndex(t => t.id === command.tabId);
    if (index < 0) throw expired();
    const target = native.tabs[index];
    const id = target.id;
    if (command.action === 'focusTab') {
      if (target.active) throw bad();
      return { action: { kind: 'tab', action: { kind: 'focus', id } } };
    }
    if (target.pinned) throw unavailable();
    if (command.action === 'closeTab') {
      if (target.active) throw unavailable();
      return {
        action: { kind: 'tab', action: { kind: 'close', id } },
        close: { target: 'tab', tab: target.position, panes: target.panes },
      };
    }
    if (command.before === command.tabId) throw bad();
    const destination =
      command.before === null
        ? native.tabs.findLast(t => !t.pinned && t !== target)
        : native.tabs[layout.tabs.findIndex(t => t.id === command.before)];
    if (!destination || destination.pinned) throw bad();
    return {
      action: {
        kind: 'tab',
        action: {
          kind: 'move',
          id,
          nextTo: destination.id,
          edge: command.before === null ? 'right' : 'left',
        },
      },
    };
  }
  const panes = layout.tabs[active].panes;
  const index = panes.findIndex(p => p.id === command.paneId);
  if (index < 0) throw expired();
  const item = tab.panes[index];
  const id = item.id;
  switch (command.action) {
    case 'focusPane':
      return { action: { kind: 'focus', id } };
    case 'split':
      return { action: { kind: 'split', id } };
    case 'movePane': {
      const before =
        command.before === null
          ? null
          : tab.panes[panes.findIndex(p => p.id === command.before)]?.id;
      if (before === undefined || before === id) throw bad();
      return { action: { kind: 'move', id, before } };
    }
    case 'resize':
      if (index + 1 >= panes.length) throw bad();
      return { action: { kind: 'resize', id, fraction: command.fraction } };
    case 'closePane':
      if (tab.panes.length < 2) throw unavailable();
      return {
        action: { kind: 'close', id },
        close: { target: 'pane', tab: tab.position, panes: [item] },
      };
  }
}

function reviewTarget(scope: LayoutCheck, pane: NativePane) {
  const page = route(pane);
  if (!page) throw unavailable();
  const names = {
    all: I18n['com.affine.plugins.confirm.layout-all'](),
    trash: I18n['com.affine.plugins.confirm.layout-trash'](),
    tags: I18n['com.affine.plugins.confirm.layout-tags'](),
    collections: I18n['com.affine.plugins.confirm.layout-collections'](),
  };
  return {
    position: pane.position,
    id: page.docId ?? page.kind,
    name:
      page.kind === 'document'
        ? (scope.session.workspace.docCollection.meta?.getDocMeta(
            page.docId ?? ''
          )?.title ?? '')
        : names[page.kind],
  };
}

export function workbenchLayoutAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  let ticket: { stamp: string; layout: Layout } | undefined;
  const clear = () => {
    ticket = undefined;
  };
  const permission = revisionScope(context, 'workbench.read', clear);
  const documents = revisionScope(context, 'notes.read', clear);
  const manage = revisionScope(context, 'workbench.manage', clear);
  const stamp = (scope: LayoutCheck, value: NativeLayout) =>
    permission(scope.session) +
    documents(scope.session) +
    (context.host.grants.has(context.entry, 'workbench.manage')
      ? manage(scope.session)
      : '-') +
    JSON.stringify(value);
  const snapshot = (scope: LayoutCheck, native: NativeLayout) => {
    scope.check();
    const key = stamp(scope, native);
    if (!ticket || ticket.stamp !== key)
      ticket = { stamp: key, layout: project(native) };
    return structuredClone(ticket.layout);
  };
  let pending = false;
  return {
    /** Only the host's native tab menu may translate a clicked tab into an
     * authorized SDK snapshot. Never publish renderer IDs to the caller. */
    tabMenuSnapshot: snapshot,
    async layout(ws: WorkspaceInfo, input: Options = {}) {
      const { signal } = parse<Options>(options, input);
      return withLayout(context, ws, false, signal, async scope => {
        const native = await scope.refresh();
        return snapshot(scope, native);
      });
    },
    async changeLayout(
      ws: WorkspaceInfo,
      input: Operation,
      raw: Options = {}
    ): Promise<{ status: 'applied' | 'cancelled' }> {
      const command = parse<Operation>(operation, input);
      const { signal } = parse<Options>(options, raw);
      if (pending)
        throw new PluginError('busy', 'Another layout action is pending');
      pending = true;
      try {
        return await withLayout(context, ws, true, signal, async scope => {
          const reviewed = ticket;
          if (!reviewed || reviewed.layout.version !== command.version)
            throw expired();
          const validate = () => {
            scope.check();
            if (ticket !== reviewed) throw expired();
          };
          const read = async () => {
            const current = await scope.refresh();
            validate();
            if (stamp(scope, current) !== reviewed.stamp) throw expired();
            return current;
          };
          const native = await read();
          const { action, close } = prepare(native, reviewed.layout, command);
          const views =
            close?.panes.map(pane => reviewTarget(scope, pane)) ?? [];
          const safe = () => {
            validate();
            if (
              close &&
              JSON.stringify(views) !==
                JSON.stringify(close.panes.map(p => reviewTarget(scope, p)))
            )
              throw expired();
            if (close?.target === 'pane') scope.paneSafe();
          };
          const apply = async () => {
            safe();
            await scope.apply(action, safe, clear);
            return 'applied' as const;
          };
          if (!close) return { status: await apply() };
          safe();
          const status = await confirmedChange(
            context,
            scope.session,
            confirm,
            async () => ({
              proposal: {
                kind: 'layout-close',
                target: close.target,
                tab: close.tab,
                views,
              },
              authorize: async () => {
                await read();
                safe();
              },
              commit: apply,
            })
          );
          return { status };
        });
      } finally {
        pending = false;
      }
    },
  };
}
