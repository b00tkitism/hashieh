import * as Y from 'yjs';
import { z } from 'zod';

import { failedAccess } from './access-audit';
import { recordAccess } from './access-audit-store';
import { stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { whenSaved } from './doc-writes';
import { docsAPI } from './docs-api';
import { documentAccessAPI } from './document-access';
import { parse, PluginError } from './errors';
import { type NativePage, nativePage } from './native-page';
import { nativeTransferAPI } from './native-transfer';
import { type ExportOptions, exportOptions } from './native-transfer-types';
import { outlineIndex } from './outline-index';
import type { Options } from './plugin';
import { publicLinksAPI } from './public-links';
import {
  type NoteAction,
  options,
  type ScopeOptions,
  type ScopeSession,
} from './scoped-notes-model';
import type { ScopeTarget } from './scoped-notes-target';
import { guardedNoteLabels } from './shared-controls-targets';

const maxText = 128 * 1024;
const appendInput = options.extend({
  version: z.string().uuid(),
  text: z
    .string()
    .min(1)
    .max(8192)
    .refine(text => !/[\r\n\0]/.test(text)),
});
const role = z.enum(['reader', 'commenter', 'editor', 'manager']);
const person = z.string().min(1).max(512);
const change = z.discriminatedUnion('action', [
  z.object({ action: z.literal('grant'), userId: person, role }).strict(),
  z.object({ action: z.literal('change'), userId: person, role }).strict(),
  z.object({ action: z.literal('revoke'), userId: person }).strict(),
]);

/** Extract text from page-mode paragraphs, lists and code in native reading
 * order. Never expand reference, embed or formatting data into a label. */
export function approvedText(body: Y.Doc) {
  let budget = 200_000;
  let text = '';
  let lines = 0;
  let truncated = false;
  outlineIndex(body, undefined, block => {
    if (truncated) return;
    const value = block.get('prop:text');
    if (!(value instanceof Y.Text)) return;
    if (lines++ > 0) text += '\n';
    for (let item = value._start; item; item = item.right) {
      if (--budget < 0)
        throw new PluginError('limit', 'Note has too many fragments');
      if (item.deleted || !(item.content instanceof Y.ContentString)) continue;
      text += item.content.str.slice(0, Math.max(0, maxText + 1 - text.length));
      if (text.length > maxText) break;
    }
    if (text.length > maxText) {
      truncated = true;
      text = text.slice(0, maxText).replace(/[\uD800-\uDBFF]$/, '');
    }
  });
  return { text, truncated };
}

function parent(page: NativePage) {
  const blocks = page.api.blocks;
  const root = [...blocks.values()]
    .find(block => block.get('sys:flavour') === 'affine:page')
    ?.get('sys:id');
  if (typeof root === 'string') {
    for (const id of page.api.children(root).reverse()) {
      const block = blocks.get(id);
      if (block?.get('sys:flavour') !== 'affine:note') continue;
      const mode = block.get('prop:displayMode');
      if (mode === undefined || mode === 'doc' || mode === 'both') return id;
    }
  }
  throw new PluginError(
    'unavailable',
    'No page section can accept a paragraph'
  );
}

type Version = {
  token: string;
  body: WeakRef<Y.Doc>;
  dispose: () => void;
};

function versions(flow: ScopeSession) {
  const current = new Map<string, Version>();
  const remove = (id: string) => current.get(id)?.dispose();
  const clear = () => current.forEach(version => version.dispose());
  flow.track(clear);
  flow.track(
    flow.session.binding.changes.subscribe(event => remove(event.docId))
  );
  return {
    issue(id: string, doc: Y.Doc) {
      remove(id);
      if (current.size >= 32) remove(current.keys().next().value ?? '');
      const body = new WeakRef(doc);
      const token = crypto.randomUUID();
      const dispose = () => {
        body.deref()?.off('update', dispose);
        if (current.get(id)?.token === token) current.delete(id);
      };
      current.set(id, { token, body, dispose });
      doc.on('update', dispose);
      return token;
    },
    current(id: string, version: string) {
      if (current.get(id)?.token !== version) throw stale();
    },
    consume(id: string, version: string, body: Y.Doc) {
      const known = current.get(id);
      if (!known || known.token !== version || known.body.deref() !== body)
        throw stale();
      known.dispose();
    },
  };
}

export function scopedCall(flow: ScopeSession, target: ScopeTarget) {
  const { signal, access } = flow;
  return async function use<T>(
    action: NoteAction,
    id: string,
    caller: AbortSignal | undefined,
    run: (
      during: AbortSignal,
      validate: () => void,
      title: string
    ) => Promise<T>
  ) {
    target.check(id, action);
    const pending = caller ? AbortSignal.any([signal, caller]) : signal;
    pending.throwIfAborted();
    await target.requireCurrent(pending);
    const guarded = await guardedNoteLabels(
      access,
      flow.session,
      [id],
      pending
    );
    const during = AbortSignal.any([pending, guarded.signal]);
    const validate = () => {
      during.throwIfAborted();
      guarded.validate();
      target.check(id, action);
    };
    try {
      await target.refreshMembership(during);
      validate();
      const output = await run(during, validate, guarded.items[0].label);
      // A server-side role change or write can invalidate its own access.
      // Return the committed outcome without returning any new note data.
      if (action === 'read') {
        await target.refreshMembership(during);
        validate();
      }
      return output;
    } finally {
      guarded.dispose();
    }
  };
}

export function scopedActions(
  flow: ScopeSession,
  target: ScopeTarget,
  data: DataContext,
  native: Pick<Options, 'confirmChange' | 'nativeSave'>
) {
  const { access, workspace, ws } = flow;
  const { host, entry } = access;
  const docs = docsAPI(data);
  const open = nativePage(data, access, docs.get);
  const reviewed = { ...access, recheckScope: target.refreshMembership };
  const links = publicLinksAPI(reviewed, native.confirmChange);
  const roles = documentAccessAPI(reviewed, native.confirmChange);
  const transfer = nativeTransferAPI(
    data,
    reviewed,
    docs.get,
    native.confirmChange,
    native.nativeSave,
    id => target.check(id, 'export')
  );
  const tokens = versions(flow);

  const use = scopedCall(flow, target);

  return {
    list: target.list,
    async read(id: string, raw: ScopeOptions = {}) {
      const opts = parse(options, raw);
      return use('read', id, opts.signal, (during, validate, title) =>
        open(ws, id, { signal: during }, 'read', async page => {
          await page.authorize([], false);
          validate();
          const body = page.note.body;
          const result = approvedText(body);
          validate();
          const version = tokens.issue(id, body);
          return { workspaceId: ws.id, id, title, version, ...result };
        })
      );
    },
    async append(id: string, raw: z.infer<typeof appendInput>) {
      const opts = parse(appendInput, raw);
      const end = recordAccess(host, entry, {
        kind: 'note-access',
        action: 'append',
        status: 'started',
      });
      try {
        target.check(id, 'write');
        tokens.current(id, opts.version);
        const result = await use('write', id, opts.signal, (during, validate) =>
          open(ws, id, { signal: during }, 'write', async page => {
            await page.authorize([], true);
            await target.refreshMembership(during);
            validate();
            tokens.consume(id, opts.version, page.note.body);
            const at = parent(page);
            page.doc.transact(() => {
              validate();
              page.doc.insertBlock(at, {
                flavour: 'affine:paragraph',
                text: opts.text,
              });
            });
            await whenSaved(data, workspace, [id]);
            return { status: 'saved' as const };
          })
        );
        end({ status: 'finished' });
        return result;
      } catch (error) {
        end({ status: failedAccess(error) });
        throw error;
      }
    },
    async requestExport(id: string, raw: ExportOptions) {
      const opts = parse(exportOptions, raw);
      return use('export', id, opts.signal, during =>
        transfer.exportPage(ws, id, { ...opts, signal: during })
      );
    },
    async requestPublication(
      id: string,
      mode: 'page' | 'edgeless' | 'revoke',
      raw: ScopeOptions = {}
    ) {
      const opts = parse(options, raw);
      return use('share', id, opts.signal, during =>
        mode === 'revoke'
          ? links.requestRevoke(ws, id, { signal: during })
          : links.requestPublish(ws, id, mode, { signal: during })
      );
    },
    async requestRole(
      id: string,
      input: z.infer<typeof change>,
      raw: ScopeOptions = {}
    ) {
      const opts = parse(options, raw);
      const selected = parse(change, input);
      return use('manage', id, opts.signal, async during => {
        switch (selected.action) {
          case 'grant':
            return roles.requestGrant(ws, id, selected.userId, selected.role, {
              signal: during,
            });
          case 'change':
            return roles.requestChangeRole(
              ws,
              id,
              selected.userId,
              selected.role,
              { signal: during }
            );
          case 'revoke':
            return roles.requestRevoke(ws, id, selected.userId, {
              signal: during,
            });
        }
      });
    },
  };
}
