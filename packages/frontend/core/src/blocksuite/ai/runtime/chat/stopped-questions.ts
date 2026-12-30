import type { AIRequestService } from '../request';
import type {
  AICreatedMessage,
  AIKeepOutcome,
} from '../request/copilot-client';

const STORAGE_KEY = 'affine-ai-stopped-questions';
/** As long as the server holds a message that is not part of its chat yet. */
const MAX_AGE = 24 * 60 * 60 * 1000;

export type StoppedQuestion = AICreatedMessage & {
  readonly workspaceId: string;
  readonly docId?: string;
  readonly answerId?: string;
  readonly input?: string;
  readonly pendingRestore?: boolean;
  readonly stoppedAt: number;
};

/** For a browser that does not let the page store anything. */
let unstored: StoppedQuestion[] = [];
const running = new Map<string, Promise<AIKeepOutcome>>();

function read(): StoppedQuestion[] {
  let stored: unknown;
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
  } catch {
    stored = [];
  }
  const oldest = Date.now() - MAX_AGE;
  const seen = new Set<string>();
  return [...(Array.isArray(stored) ? stored : []), ...unstored].filter(
    question => {
      if (!question || question.stoppedAt <= oldest) return false;
      if (seen.has(question.messageId)) return false;
      seen.add(question.messageId);
      return true;
    }
  );
}

function write(questions: StoppedQuestion[]) {
  unstored = [];
  try {
    if (questions.length)
      localStorage.setItem(STORAGE_KEY, JSON.stringify(questions));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    unstored = questions;
  }
}

/**
 * Questions that the server has, but whose chat did not have them yet when they
 * were stopped. They are listed until the chat has them, also after a reload.
 */
export const stoppedQuestions = {
  list: (filter: Partial<Pick<StoppedQuestion, 'workspaceId' | 'sessionId'>>) =>
    read().filter(
      ({ workspaceId, sessionId, pendingRestore }) =>
        !pendingRestore &&
        workspaceId === (filter.workspaceId ?? workspaceId) &&
        sessionId === (filter.sessionId ?? sessionId)
    ),

  find: (messageId: string) =>
    read().find(
      question => !question.pendingRestore && question.messageId === messageId
    ),

  add(question: Omit<StoppedQuestion, 'stoppedAt' | 'pendingRestore'>) {
    this.remove(question.messageId);
    write([...read(), { ...question, stoppedAt: Date.now() }]);
  },

  remove(messageId: string) {
    write(read().filter(question => question.messageId !== messageId));
  },

  markPendingRestore(question: StoppedQuestion) {
    if (!question.input?.trim()) return;
    const rest = read().filter(item => item.messageId !== question.messageId);
    write([
      ...rest,
      { ...question, pendingRestore: true, stoppedAt: Date.now() },
    ]);
  },

  consumePendingRestores(workspaceId: string, docId?: string) {
    const all = read();
    const matched: string[] = [];
    const remaining: StoppedQuestion[] = [];
    for (const item of all) {
      if (
        item.pendingRestore &&
        item.workspaceId === workspaceId &&
        (!docId || !item.docId || item.docId === docId)
      ) {
        if (item.input?.trim()) matched.push(item.input);
      } else {
        remaining.push(item);
      }
    }
    if (remaining.length !== all.length) write(remaining);
    return matched;
  },

  clear() {
    unstored = [];
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  },

  /** Asks the server once. Several callers share what it says. */
  keep(
    request: AIRequestService,
    question: StoppedQuestion,
    options?: { stopFirst?: boolean }
  ) {
    const { sessionId, messageId, answerId } = question;
    const current = running.get(messageId);
    if (current) return current;
    const attempt = (async (): Promise<AIKeepOutcome> => {
      if (options?.stopFirst && answerId) {
        await request.stopAnswer(sessionId, answerId).catch(() => {});
      }
      let outcome = await request.keepMessage({ sessionId, messageId });
      if (outcome === 'unsupported') {
        // Best-effort withdraw on older servers so the submission cannot be double-accepted.
        const withdrawn = await request
          .withdrawMessage({ sessionId, messageId })
          .catch(() => undefined);
        if (withdrawn === 'accepted') outcome = 'kept';
      }
      // It can be the chat of somebody else who used this browser.
      if (outcome !== 'missing') this.remove(messageId);
      return outcome;
    })().finally(() => running.delete(messageId));
    running.set(messageId, attempt);
    return attempt;
  },
};
