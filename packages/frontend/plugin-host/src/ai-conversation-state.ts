import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { z } from 'zod';

import { denied } from './access-session';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

export type ChatTarget = {
  workspaceId: string;
  sessionId: string;
  docId?: string;
  panelDocId?: string;
};
export type ChatLine = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  position: number;
};
export type ChatText = { lines: ChatLine[]; documents: string[] };
export type ChatSelection = {
  kind: 'conversation' | 'message';
  messages: readonly { role: ChatLine['role']; text: string }[];
};
export type ChatEvent = { type: 'opened' | 'closed' | 'changed' };
export type ChatSurface = {
  target: ChatTarget;
  messages: readonly unknown[];
  current: () => boolean;
  pending?: boolean;
};
export type ChatChoice = (
  text: ChatText,
  owner: { name: string; id: string },
  signal: AbortSignal
) => Promise<'all' | number | null>;
export type ChatAdapter = {
  choose?: ChatChoice;
  current: () => ChatSurface | undefined;
  settle?: (signal: AbortSignal) => Promise<ChatSurface | undefined>;
  validate: () => void;
  watchAccess: (close: () => void) => () => void;
  watchView: (changed: () => void) => () => void;
  history: (
    target: ChatTarget,
    signal: AbortSignal
  ) => Promise<CopilotChatHistoryFragment | null>;
  reveal: (
    target: ChatTarget,
    messageId: string | undefined,
    signal: AbortSignal,
    authorize: () => Promise<CopilotChatHistoryFragment>
  ) => Promise<void>;
};
export const unavailable = () =>
  new PluginError(
    'unavailable',
    'Open a saved conversation in the native chat'
  );
export const stale = () =>
  new PluginError('stale', 'Review this conversation again');
export const busy = () =>
  new PluginError('busy', 'Finish the current chat action first');
const large = () => new PluginError('limit', 'Choose a shorter conversation');
const receipt = z.object({
  requiredDocIds: z.array(z.string()).max(32),
  requiredArtifactIds: z.array(z.string()).max(0),
});

export function chatText(
  target: ChatTarget,
  raw: readonly unknown[] | null | undefined,
  mounted = false
): ChatText {
  if (!Array.isArray(raw)) throw unavailable();
  if (raw.length > 128) throw large();
  const documents = new Set<string>();
  const include = (id: string) => {
    if (!validId(id) || id === target.workspaceId) throw denied();
    documents.add(id);
    if (documents.size > 32) throw large();
  };
  if (target.panelDocId) include(target.panelDocId);
  if (target.docId) include(target.docId);
  const lines: ChatLine[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const [position, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || !('role' in item)) continue;
    const { id, role, content, scopeSnapshot, streamObjects } = item;
    if (role !== 'user' && role !== 'assistant') continue;
    // A just-sent native prompt has no ID until its saved session reloads.
    // It may be matched by position, never used as an authorized identity.
    if (
      typeof id !== 'string' ||
      (!id && !mounted) ||
      id.length > 256 ||
      seen.has(id)
    )
      throw stale();
    if (id) seen.add(id);
    if (scopeSnapshot != null) {
      const checked = receipt.safeParse(scopeSnapshot);
      if (!checked.success) throw denied();
      checked.data.requiredDocIds.forEach(include);
    }
    let text = content;
    if (role === 'assistant' && streamObjects != null) {
      if (!Array.isArray(streamObjects)) throw stale();
      if (streamObjects.length > 4096) throw large();
      if (streamObjects.length) {
        // The native copy command uses just the rendered text deltas.
        // No fallback to a hidden assistant payload if a tool ran.
        text = '';
        for (const row of streamObjects) {
          if (row?.type !== 'text-delta') continue;
          if (typeof row.textDelta !== 'string') throw stale();
          if (text.length + row.textDelta.length > 65536) throw large();
          text += row.textDelta;
        }
      }
    }
    if (typeof text !== 'string') throw stale();
    total += text.length;
    if (total > 65536) throw large();
    if (text.trim()) lines.push({ id, role, text, position });
  }
  if (!lines.length) throw unavailable();
  return { lines, documents: [...documents].sort() };
}

export function matchDisplayed(displayed: ChatText, saved: ChatText) {
  if (
    displayed.lines.length !== saved.lines.length ||
    displayed.documents.some(id => !saved.documents.includes(id)) ||
    displayed.lines.some(({ id, role, text }, index) => {
      const row = saved.lines[index];
      return (
        !row ||
        (!!id && row.id !== id) ||
        row.role !== role ||
        row.text !== text
      );
    })
  )
    throw stale();
  return saved;
}
export function sameTarget(a: ChatTarget, b: ChatTarget) {
  return (
    a.workspaceId === b.workspaceId &&
    a.sessionId === b.sessionId &&
    a.docId === b.docId &&
    a.panelDocId === b.panelDocId
  );
}
export function fromHistory(
  target: ChatTarget,
  history: CopilotChatHistoryFragment | null
) {
  if (
    !history ||
    history.workspaceId !== target.workspaceId ||
    history.sessionId !== target.sessionId ||
    (history.docId ?? undefined) !== target.docId ||
    history.action
  )
    throw stale();
  return chatText(target, history.messages);
}
/** Match unpersisted UI row IDs only after checking the exact visible
 * order. A blank or tool-only message may still occupy an element. */
export function displayedChatRow(
  target: ChatTarget,
  rows: readonly unknown[],
  history: CopilotChatHistoryFragment,
  messageId: string
) {
  const displayed = chatText(target, rows, true);
  const saved = matchDisplayed(displayed, fromHistory(target, history));
  const index = saved.lines.findIndex(row => row.id === messageId);
  const row = displayed.lines[index];
  if (!row) throw stale();
  return row.position;
}
export function selectedText(text: ChatText, id?: string): ChatSelection {
  const rows = id ? text.lines.filter(row => row.id === id) : text.lines;
  if (!rows.length) throw stale();
  return {
    kind: id ? 'message' : 'conversation',
    messages: Object.freeze(
      rows.map(({ role, text }) => Object.freeze({ role, text }))
    ),
  };
}
