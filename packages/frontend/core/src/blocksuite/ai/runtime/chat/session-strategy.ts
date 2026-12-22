import type { CopilotChatHistoryFragment } from '@affine/graphql';

import type { AIRequestService } from '../request';
import { type AIChatScope, type AIChatTab, createDraftTab } from './state';

export type OpenSessionResult =
  | {
      type: 'opened';
      session: CopilotChatHistoryFragment;
    }
  | {
      type: 'navigate';
      target: {
        workspaceId: string;
        docId: string;
        sessionId: string;
      };
      resetTabs: true;
    };

export interface AIChatSessionStrategy {
  loadInitialSession(
    scope: AIChatScope,
    request: AIRequestService,
    signal?: AbortSignal
  ): Promise<CopilotChatHistoryFragment | null>;
  createDraftSession(scope: AIChatScope): AIChatTab;
  createSession(
    scope: AIChatScope,
    request: AIRequestService,
    options?: { pinned?: boolean },
    signal?: AbortSignal
  ): Promise<CopilotChatHistoryFragment | null | undefined>;
  canOpenAsTab(
    session: CopilotChatHistoryFragment,
    scope: AIChatScope
  ): boolean;
  openSession(
    session: CopilotChatHistoryFragment,
    scope: AIChatScope
  ): OpenSessionResult;
}

async function loadSessionHistory(
  request: AIRequestService,
  workspaceId: string,
  sessionId: string,
  fallback: CopilotChatHistoryFragment | null,
  signal?: AbortSignal
) {
  if (signal?.aborted) return null;
  const session = await request.getSession(workspaceId, sessionId, signal);
  return signal?.aborted ? null : (session ?? fallback);
}

export class DocAIChatSessionStrategy implements AIChatSessionStrategy {
  async loadInitialSession(
    scope: AIChatScope,
    request: AIRequestService,
    signal?: AbortSignal
  ) {
    if (scope.kind !== 'doc' || signal?.aborted) return null;
    const pinned = await request.getSessions(
      scope.workspaceId,
      undefined,
      { pinned: true, limit: 1 },
      signal
    );
    if (signal?.aborted) return null;
    if (Array.isArray(pinned) && pinned[0]) {
      return loadSessionHistory(
        request,
        scope.workspaceId,
        pinned[0].sessionId,
        pinned[0],
        signal
      );
    }
    if (scope.pendingSessionId) {
      return loadSessionHistory(
        request,
        scope.workspaceId,
        scope.pendingSessionId,
        null,
        signal
      );
    }

    const docSessions = await request.getSessions(
      scope.workspaceId,
      scope.docId,
      {
        action: false,
        fork: false,
        limit: 1,
      },
      signal
    );
    if (signal?.aborted) return null;
    const session = docSessions?.[0];
    if (!session) return null;
    return loadSessionHistory(
      request,
      scope.workspaceId,
      session.sessionId,
      session,
      signal
    );
  }

  createDraftSession(scope: AIChatScope) {
    return createDraftTab(scope);
  }

  createSession(
    scope: AIChatScope,
    request: AIRequestService,
    options: { pinned?: boolean } = {},
    signal?: AbortSignal
  ) {
    if (scope.kind !== 'doc' || signal?.aborted) return Promise.resolve(null);
    return request.createSessionWithHistory(
      {
        workspaceId: scope.workspaceId,
        docId: scope.docId,
        promptName: 'Chat With AFFiNE AI',
        reuseLatestChat: false,
        pinned: options.pinned,
      },
      signal
    );
  }

  canOpenAsTab(session: CopilotChatHistoryFragment, scope: AIChatScope) {
    return (
      scope.kind === 'doc' && (!session.docId || session.docId === scope.docId)
    );
  }

  openSession(session: CopilotChatHistoryFragment, scope: AIChatScope) {
    if (this.canOpenAsTab(session, scope)) {
      return { type: 'opened' as const, session };
    }
    if (scope.kind === 'doc' && session.docId) {
      return {
        type: 'navigate' as const,
        target: {
          workspaceId: session.workspaceId,
          docId: session.docId,
          sessionId: session.sessionId,
        },
        resetTabs: true as const,
      };
    }
    return { type: 'opened' as const, session };
  }
}

export class WorkspaceAIChatSessionStrategy implements AIChatSessionStrategy {
  async loadInitialSession(
    scope: AIChatScope,
    request: AIRequestService,
    signal?: AbortSignal
  ) {
    if (signal?.aborted) return null;
    const sessions = await request.getSessions(
      scope.workspaceId,
      undefined,
      { pinned: true, limit: 1 },
      signal
    );
    if (signal?.aborted) return null;
    const session = sessions?.[0];
    if (!session) return null;
    return loadSessionHistory(
      request,
      scope.workspaceId,
      session.sessionId,
      session,
      signal
    );
  }

  createDraftSession(scope: AIChatScope) {
    return createDraftTab(scope);
  }

  createSession(
    scope: AIChatScope,
    request: AIRequestService,
    options: { pinned?: boolean } = {},
    signal?: AbortSignal
  ) {
    if (signal?.aborted) return Promise.resolve(null);
    return request.createSessionWithHistory(
      {
        workspaceId: scope.workspaceId,
        promptName: 'Chat With AFFiNE AI',
        reuseLatestChat: false,
        pinned: options.pinned,
      },
      signal
    );
  }

  canOpenAsTab(session: CopilotChatHistoryFragment, scope: AIChatScope) {
    return session.workspaceId === scope.workspaceId && !session.docId;
  }

  openSession(session: CopilotChatHistoryFragment) {
    return { type: 'opened' as const, session };
  }
}

export class ForkAIChatSessionStrategy implements AIChatSessionStrategy {
  async loadInitialSession(
    scope: AIChatScope,
    request: AIRequestService,
    signal?: AbortSignal
  ) {
    if (
      scope.kind !== 'fork' &&
      scope.kind !== 'chat-block' &&
      scope.kind !== 'playground'
    ) {
      return null;
    }
    const parentSessionId =
      'parentSessionId' in scope ? scope.parentSessionId : undefined;
    if (!parentSessionId || signal?.aborted) return null;
    return loadSessionHistory(
      request,
      scope.workspaceId,
      parentSessionId,
      null,
      signal
    );
  }

  createDraftSession(scope: AIChatScope) {
    return createDraftTab(scope);
  }

  async createSession(
    scope: AIChatScope,
    request: AIRequestService,
    options: { pinned?: boolean } = {},
    signal?: AbortSignal
  ) {
    if (signal?.aborted) return null;
    const docId = 'docId' in scope ? scope.docId : undefined;
    const parentSessionId =
      'parentSessionId' in scope ? scope.parentSessionId : undefined;
    if (!parentSessionId) {
      return request.createSessionWithHistory(
        {
          workspaceId: scope.workspaceId,
          docId,
          promptName: 'Chat With AFFiNE AI',
          reuseLatestChat: false,
          pinned: options.pinned,
        },
        signal
      );
    }

    const latestMessageId =
      'latestMessageId' in scope ? scope.latestMessageId : undefined;
    const forkSessionId = await request.forkChat(
      {
        workspaceId: scope.workspaceId,
        docId: docId ?? '',
        sessionId: parentSessionId,
        ...(latestMessageId ? { latestMessageId } : {}),
      },
      signal
    );
    if (!forkSessionId || signal?.aborted) return null;
    return loadSessionHistory(
      request,
      scope.workspaceId,
      forkSessionId,
      null,
      signal
    );
  }

  canOpenAsTab(session: CopilotChatHistoryFragment, scope: AIChatScope) {
    return session.workspaceId === scope.workspaceId;
  }

  openSession(session: CopilotChatHistoryFragment) {
    return { type: 'opened' as const, session };
  }
}

export class ChatBlockAIChatSessionStrategy extends ForkAIChatSessionStrategy {}

export class PlaygroundAIChatSessionStrategy extends ForkAIChatSessionStrategy {}
