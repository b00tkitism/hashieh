import { I18n } from '@affine/i18n';
import type * as Y from 'yjs';
import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  openAccess,
} from './access-session';
import {
  type AttachmentInfo,
  inspectAttachment,
  mediaKind,
} from './attachment-model';
import { parse, PluginError } from './errors';
import type { Host } from './host';
import { abortable, bounded } from './lifetime';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import { notify } from './ui';

type Run = (
  attachment: AttachmentInfo,
  signal: AbortSignal
) => void | Promise<void>;
const action = z
  .object({
    id: z.string().regex(/^[A-Za-z][\w.-]{0,63}$/),
    title: z
      .string()
      .min(1)
      .max(100)
      .refine(
        value =>
          !!value.trim() &&
          !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
            value
          )
      ),
    kinds: z
      .array(mediaKind)
      .min(1)
      .max(5)
      .refine(items => new Set(items).size === items.length)
      .optional(),
    run: z.custom<Run>(value => typeof value === 'function'),
  })
  .strict();
type Action = z.infer<typeof action>;
export type AttachmentAction = Omit<Action, 'kinds'> & {
  kinds?: readonly NonNullable<Action['kinds']>[number][];
};
type Dispatch = (
  info: AttachmentInfo,
  body: Y.Doc,
  signal: AbortSignal,
  callback: Run
) => Promise<void>;
type Registration = {
  context: AccessContext;
  scope: (session: AccessSession) => string;
  action: Action;
  signal: AbortSignal;
  dispatch: Dispatch;
};
const registrations = new WeakMap<Host, Map<string, Registration>>();

export function registerAttachmentAction(
  context: AccessContext,
  scope: Registration['scope'],
  dispatch: Dispatch,
  input: AttachmentAction
) {
  context.check('notes.read');
  const spec = parse<Action>(action, input);
  const { host, entry } = context;
  const { lifetime, manifest } = entry;
  const items = registrations.get(host) ?? new Map<string, Registration>();
  const id = 'attachment:' + manifest.id + ':' + spec.id;
  if (items.has(id))
    throw new PluginError('invalid', 'Duplicate attachment action');
  if (
    [...items.values()].filter(item => item.context.entry === entry).length >=
    16
  )
    throw new PluginError(
      'limit',
      'At most 16 attachment actions per extension'
    );
  const grant = host.grants.signal(entry, 'notes.read');
  const controller = new AbortController();
  const run = lifetime.timed('attachment:' + spec.id, spec.run);
  items.set(id, {
    context,
    scope,
    action: { ...spec, run },
    signal: controller.signal,
    dispatch,
  });
  registrations.set(host, items);
  const sub = lifetime.add(() => {
    grant.removeEventListener('abort', sub.dispose);
    items.delete(id);
    controller.abort(new PluginError('closed', 'Attachment action closed'));
    host.update();
  }, 'attachment-action');
  grant.addEventListener('abort', sub.dispose, { once: true });
  if (grant.aborted) sub.dispose();
  else host.update();
  return sub;
}

type Item = { id: string; title: string; run: () => Promise<void> };

/** Building a native menu never calls the plugin. Only after a user action,
 * a fresh note read and a version check does a callback receive metadata. */
export function attachmentItems(
  host: Host,
  docId: string,
  blockId: string,
  body: Y.Doc
): Item[] {
  const items = registrations.get(host);
  if (!items?.size || !validId(docId) || !validId(blockId)) return [];
  const { binding } = host;
  const { workspace } = binding;
  if (
    !workspace ||
    workspace.openOptions?.isSharedMode ||
    workspace.docCollection.docs.get(docId)?.spaceDoc !== body ||
    !binding.hasDocument(docId) ||
    isDenied(binding, workspace, docId) ||
    workspace.docCollection.meta?.getDocMeta(docId)?.trash
  )
    return [];
  let info: AttachmentInfo;
  try {
    info = inspectAttachment(body, workspace.id, docId, blockId).info;
  } catch {
    return [];
  }
  const offered: Item[] = [];
  for (const [id, { context, action, signal, scope, dispatch }] of items) {
    if (
      signal.aborted ||
      !isEnabled(context.entry.status) ||
      (action.kinds && !action.kinds.includes(info.kind))
    )
      continue;
    try {
      const session = openAccess(
        context,
        { id: workspace.id },
        ['notes.read'],
        signal,
        true
      );
      try {
        const version = scope(session) + info.version;
        offered.push({
          id,
          title: action.title,
          run: () => dispatch({ ...info, version }, body, signal, action.run),
        });
      } finally {
        session.dispose();
      }
    } catch {
      // A stale account, grant or installation contributes nothing.
    }
  }
  return offered;
}

export function invokeAttachment(item: Item) {
  item
    .run()
    .catch(() => notify(I18n['com.affine.plugins.action-unavailable']()));
}

export async function runAttachmentAction(
  context: AccessContext,
  info: AttachmentInfo,
  signal: AbortSignal,
  check: () => void,
  callback: Run
) {
  const { binding } = context.host;
  const pending = new AbortController();
  const active = AbortSignal.any([pending.signal, signal]);
  const stop = binding.changes.subscribe(change => {
    if (change.docId !== info.docId) return;
    try {
      check();
      if (change.kind === 'access') pending.abort();
    } catch {
      pending.abort();
    }
  });
  const permission = binding.accessChanged.subscribe(() => {
    try {
      check();
    } catch {
      pending.abort();
    }
  });
  try {
    check();
    active.throwIfAborted();
    await bounded(() =>
      abortable(active, Promise.resolve(callback({ ...info }, active)))
    );
    check();
  } finally {
    stop();
    permission();
    pending.abort();
  }
}
