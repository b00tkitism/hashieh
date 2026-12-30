import { z } from 'zod';

import type { AccessContext } from './access-session';
import { type ChatAccess, chatAccess } from './ai-conversation-access';
import { selectChatText } from './ai-conversation-picker';
import {
  busy,
  type ChatEvent,
  type ChatSelection,
  type ChatTarget,
  chatText,
  matchDisplayed,
  sameTarget,
  selectedText,
  stale,
  unavailable,
} from './ai-conversation-state';
import { confirmedChange } from './confirmed-change';
import { parse, PluginError } from './errors';
import { abortable, invoke } from './lifetime';
import type { Options } from './plugin';
import type { WorkspaceInfo } from './workspace';

const choosing = new WeakSet<AccessContext['host']>();
const request = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();

async function review(
  context: AccessContext,
  options: Options,
  scope: ChatAccess
) {
  const { signal, adapter, session, validate } = scope;
  const surface = adapter.current() ?? (await adapter.settle?.(signal));
  if (
    !surface ||
    surface.pending ||
    surface.target.workspaceId !== session.workspace.id
  )
    throw unavailable();
  const { target } = surface;
  const displayed = chatText(target, surface.messages, true);
  const current = () => {
    validate();
    if (context.host.ai.isRunning()) throw busy();
    if (!surface.current()) throw stale();
  };
  const stop = adapter.watchView(() => {
    if (!surface.current()) scope.close();
  });
  const timeout = setTimeout(scope.close, 120000);
  try {
    current();
    await scope.watch(displayed.documents);
    const text = matchDisplayed(
      displayed,
      (await scope.authorize(target, true)).text
    );
    current();
    const authorize = async () => {
      current();
      const fresh = await scope.authorize(target);
      current();
      if (JSON.stringify(text) !== JSON.stringify(fresh.text)) throw stale();
    };
    const { id, name } = context.entry.manifest;
    const choice = await abortable(
      signal,
      (adapter.choose ?? selectChatText)(text, { id, name }, signal)
    );
    current();
    if (choice === null) return null;
    const messageId = choice === 'all' ? undefined : text.lines[choice]?.id;
    if (choice !== 'all' && !messageId) throw stale();
    const selection = selectedText(text, messageId);
    const result = await confirmedChange(
      context,
      session,
      options.confirmChange,
      async () => {
        current();
        return {
          proposal: { kind: 'ai-conversation', messages: selection.messages },
          authorize,
          commit: async () => {
            current();
            return true;
          },
        };
      }
    );
    current();
    return result === 'cancelled'
      ? null
      : {
          selection,
          target,
          messageId,
          index: choice === 'all' ? undefined : choice,
        };
  } finally {
    clearTimeout(timeout);
    stop();
  }
}

/** Only an approved snapshot and its private target survive review. A mounted
 * editor, complete history, and hidden message fields are never retained. */
function share(
  context: AccessContext,
  scope: ChatAccess,
  target: ChatTarget,
  selection: ChatSelection,
  messageId?: string,
  index?: number
) {
  const { adapter, signal, track, validate, close } = scope;
  const listeners = new Set<(event: ChatEvent) => void>();
  const lifetime = new AbortController();
  let opened = true;
  let previous = JSON.stringify(selection.messages);
  let queued = false;
  let running = false;
  let reopening = false;
  const emit = (type: ChatEvent['type']) => {
    const event = Object.freeze({ type });
    const snapshot = Array.from(listeners);
    for (const listener of snapshot) {
      if (!listeners.has(listener) || signal.aborted) continue;
      validate();
      invoke(() => listener(event), 'Chat listener failed');
    }
  };
  const snapshot = () => {
    const surface = adapter.current();
    if (!surface || !sameTarget(surface.target, target)) return;
    if (surface.pending) return null;
    const displayed = chatText(target, surface.messages, true);
    if (
      messageId &&
      index !== undefined &&
      displayed.lines[index]?.id === '' &&
      !displayed.lines.some(row => row.id === messageId)
    )
      displayed.lines[index].id = messageId;
    return JSON.stringify(selectedText(displayed, messageId).messages);
  };
  const authorize = async () => {
    const fresh = await scope.authorize(target);
    selectedText(fresh.text, messageId);
    return fresh;
  };
  const refresh = async () => {
    while (queued && !signal.aborted) {
      queued = false;
      const key = snapshot();
      if (key === null) continue;
      if ((key !== undefined) === opened && (!opened || key === previous))
        continue;
      const fresh = await authorize();
      validate();
      if (snapshot() !== key) {
        queued = true;
        continue;
      }
      if (key === undefined) {
        opened = false;
        emit('closed');
        continue;
      }
      const mounted = adapter.current();
      if (!mounted || mounted.pending || !sameTarget(mounted.target, target))
        throw stale();
      matchDisplayed(chatText(target, mounted.messages, true), fresh.text);
      if (JSON.stringify(selectedText(fresh.text, messageId).messages) !== key)
        throw stale();
      if (!opened) {
        opened = true;
        emit('opened');
      }
      if (previous !== key) {
        previous = key;
        emit('changed');
      }
    }
  };
  const changed = () => {
    if (signal.aborted) return;
    queued = true;
    if (running) return;
    running = true;
    queueMicrotask(() => {
      refresh()
        .catch(close)
        .finally(() => {
          running = false;
          if (queued && !signal.aborted) changed();
        })
        .catch(close);
    });
  };
  track(() => {
    listeners.clear();
    lifetime.abort();
  });
  track(adapter.watchView(changed));
  validate();
  return Object.freeze({
    ...selection,
    signal: lifetime.signal,
    dispose: close,
    onDidChange(listener: (event: ChatEvent) => void) {
      validate();
      if (typeof listener !== 'function')
        throw new PluginError('invalid', 'Expected a callback');
      if (listeners.size >= 32)
        throw new PluginError('limit', 'Too many chat listeners');
      const deliver = context.entry.lifetime.timed('ai-conversation', listener);
      listeners.add(deliver);
      return {
        dispose: () => {
          listeners.delete(deliver);
        },
      };
    },
    async reopen(raw: unknown = {}) {
      validate();
      if (reopening || context.host.ai.isRunning()) throw busy();
      const { signal: caller } = parse(request, raw);
      const during = caller ? AbortSignal.any([signal, caller]) : signal;
      during.throwIfAborted();
      reopening = true;
      try {
        await abortable(during, authorize());
        validate();
        during.throwIfAborted();
        await abortable(
          during,
          adapter.reveal(target, messageId, during, async () => {
            during.throwIfAborted();
            const { history } = await authorize();
            validate();
            during.throwIfAborted();
            return history;
          })
        );
        validate();
        changed();
      } catch (error) {
        during.throwIfAborted();
        if (error instanceof PluginError) throw error;
        throw unavailable();
      } finally {
        reopening = false;
      }
    },
  });
}

export function aiConversationsAPI(context: AccessContext, options: Options) {
  let count = 0;
  const { host } = context;
  return {
    async choose(ws: WorkspaceInfo, raw: unknown = {}) {
      const { signal } = parse(request, raw);
      if (choosing.has(host) || host.ai.isRunning()) throw busy();
      if (count >= 4)
        throw new PluginError('limit', 'Close an earlier chat selection first');
      choosing.add(host);
      let scope: ChatAccess | undefined;
      try {
        scope = await chatAccess(context, options, ws, signal);
        const result = await review(context, options, scope);
        if (!result) return null;
        const { selection, target, messageId, index } = result;
        scope.validate();
        const handle = share(
          context,
          scope,
          target,
          selection,
          messageId,
          index
        );
        count++;
        scope.track(() => {
          count--;
        });
        scope = undefined;
        return handle;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof PluginError) throw error;
        throw unavailable();
      } finally {
        choosing.delete(host);
        scope?.close();
      }
    },
  };
}
