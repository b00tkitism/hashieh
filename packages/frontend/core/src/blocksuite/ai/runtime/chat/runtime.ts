import type { CopilotChatHistoryFragment } from '@affine/graphql';

import {
  GeneralNetworkError,
  NoAnswerYetError,
  SentSourcesChangedError,
  UnauthorizedError,
} from '../../provider/error';
import type { AIRequestService } from '../request';
import type {
  AICreatedMessage,
  AIWithdrawOutcome,
} from '../request/copilot-client';
import type {
  AIChatAction,
  AIChatSendOptions,
  AIChatSourcePlan,
} from './actions';
import type { AIChatSessionStrategy } from './session-strategy';
import {
  type AIChatMessage,
  type AIChatScope,
  type AIChatScopeSelector,
  type AIChatSnapshot,
  type AIChatStatus,
  type AIChatTab,
  createDraftTab,
  createInitialComposerState,
  sessionToTab,
} from './state';
import { stoppedQuestions } from './stopped-questions';

const ANSWER_POLL = 2_000;
/** For half an hour, which is how long the server can take for an answer. */
const STOP_ATTEMPTS = 900;
/** Before a Stop that the server or a proxy did not take is sent again. */
const STOP_PAUSES = [1_000, 2_000, 4_000, 8_000, 16_000];
/** A chat is not shown later than this for a question that it does not have. */
const KEEP_WAIT = 10_000;

type RuntimeOptions = {
  request: AIRequestService;
  scope: AIChatScope;
  strategy: AIChatSessionStrategy;
};

type CreatedChatMessage = AICreatedMessage & {
  /** The sources the server stored with it. */
  readonly selection: string | undefined;
  readonly plan: AIChatSourcePlan | undefined;
  /** Why it has no answer yet, unless the user stopped it. */
  readonly failure?: Error;
  /** It is part of the chat, so only its answer can still be requested. */
  readonly isAccepted?: boolean;
};

/** The server answers a message with the sources it was created with. */
function assertSameSources(
  message: CreatedChatMessage | undefined,
  selection: string | undefined
) {
  if (message && message.selection !== selection)
    throw new SentSourcesChangedError(
      'The sources of the message changed after it was created'
    );
}

type ComposerAttachment = {
  readonly value: string | Blob | File;
  readonly selectorKey?: string | File;
};

export class AIChatRuntime {
  private readonly listeners = new Set<() => void>();
  private disposed = false;
  private requestSeq = 0;
  /** The server has the question of the request that is running now. */
  private isQuestionSaved = false;
  /** The answer that this chat waits for, which Stop also ends at the server. */
  private answer?: { sessionId: string; answerId: string };
  private scopeRevision = 0;
  private disposeAbortController = new AbortController();
  private scopeAbortController = new AbortController();
  private historyRequestSeq = 0;
  private initialSessionController: AbortController | null = null;
  private historyAbortController: AbortController | null = null;
  private requestAbortController: AbortController | null = null;
  private pendingSessionId: string | null = null;
  private createSessionPromiseKey: string | null = null;
  private createSessionPromise: Promise<
    CopilotChatHistoryFragment | null | undefined
  > | null = null;
  private snapshot: AIChatSnapshot;
  private composerTextRevision = 0;
  private composerAttachments: readonly ComposerAttachment[] = [];
  private retrySend?: {
    prepared: ReturnType<AIChatRuntime['captureSend']>;
    userMessage: AIChatMessage;
    sessionId: string | null;
    isScopeCurrent: () => boolean;
    message?: CreatedChatMessage;
    isStopped?: boolean;
    /**
     * An answer started. Retry only asks for another one, but the composer still
     * holds what was sent until an answer is complete.
     */
    isDelivered?: boolean;
  };

  constructor(private readonly options: RuntimeOptions) {
    this.snapshot = this.createInitialSnapshot(options.scope);
  }

  getSnapshot = () => this.snapshot;

  attach() {
    if (!this.disposed) return;
    this.disposed = false;
    this.disposeAbortController = new AbortController();
    this.scopeAbortController = new AbortController();
  }

  captureScope = () => {
    const revision = this.scopeRevision;
    return () => !this.disposed && revision === this.scopeRevision;
  };

  captureRequest = () => {
    const sequence = this.requestSeq;
    return () => !this.disposed && sequence === this.requestSeq;
  };

  prepareSend(action: Extract<AIChatAction, { type: 'send' }>) {
    const isCurrent = this.captureRequest();
    const prepared = this.captureSend(action);
    const { onAccepted, onCompleted } = action;
    let consumed = false;
    return async (attachmentPreviews?: string[], plan?: AIChatSourcePlan) => {
      if (consumed) return;
      consumed = true;
      if (!isCurrent()) return;
      if (plan) prepared.applyPlan(plan);
      if (attachmentPreviews)
        prepared.options.attachmentPreviews = [...attachmentPreviews];
      await this.send(
        prepared.options,
        false,
        onAccepted,
        onCompleted,
        prepared
      );
    };
  }

  subscribe = (listener: () => void) => {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  async createSession(options: { pinned?: boolean } = {}) {
    if (this.disposed) return undefined;
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return undefined;
    this.commit({ readiness: 'ready', status: 'loading', error: null });
    try {
      signal.throwIfAborted();
      const session = await this.options.strategy.createSession(
        this.snapshot.scope,
        this.options.request,
        options,
        signal
      );
      if (seq !== this.requestSeq || signal.aborted) return undefined;
      if (session) this.openSessionObject(session, true);
      if (seq !== this.requestSeq || signal.aborted) return undefined;
      this.commit({ status: 'idle' });
      return session ?? undefined;
    } catch (error) {
      if (seq !== this.requestSeq || signal.aborted) return undefined;
      this.commit({ status: 'error', error: this.toError(error) });
      throw error;
    }
  }

  loadInitialSession() {
    if (this.disposed) return Promise.resolve(null);
    return this.beginInitialSession(this.snapshot.scope).promise;
  }

  private cancelRequest() {
    const seq = ++this.requestSeq;
    this.isQuestionSaved = false;
    this.answer = undefined;
    const initial = this.initialSessionController;
    const request = this.requestAbortController;
    this.initialSessionController = null;
    this.requestAbortController = null;
    this.pendingSessionId = null;
    this.createSessionPromise = null;
    this.createSessionPromiseKey = null;
    this.options.request.cancelActiveEditorWork();
    initial?.abort();
    request?.abort();
    if (
      seq === this.requestSeq &&
      this.snapshot.composer.scopeSelection.syncing
    )
      this.updateScopeSelection({ syncing: false });
    return seq;
  }

  private beginRequest() {
    const seq = this.cancelRequest();
    const controller = new AbortController();
    if (this.disposed || seq !== this.requestSeq) controller.abort();
    else this.requestAbortController = controller;
    return { seq, signal: controller.signal };
  }

  private beginInitialSession(scope: AIChatScope) {
    const previous = this.initialSessionController;
    const controller = new AbortController();
    this.initialSessionController = controller;
    previous?.abort();
    const promise = (async () => {
      try {
        controller.signal.throwIfAborted();
        const earlier = this.keepEarlier(scope.workspaceId, controller.signal);
        if (earlier) await earlier;
        controller.signal.throwIfAborted();
        const session = await this.options.strategy.loadInitialSession(
          scope,
          this.options.request,
          controller.signal
        );
        return controller.signal.aborted ? null : session;
      } catch (error) {
        if (controller.signal.aborted) return null;
        throw error;
      } finally {
        if (this.initialSessionController === controller) {
          this.initialSessionController = null;
        }
      }
    })();
    return { promise, signal: controller.signal };
  }

  private preserveUnconsumedRestoredInput() {
    const restored = this.snapshot.restoredInput;
    if (!restored) return;
    stoppedQuestions.markPendingRestore({
      workspaceId: this.snapshot.scope.workspaceId,
      docId: restored.docId ?? this.currentDocId(),
      sessionId: '',
      messageId: restored.id,
      input: restored.text,
      stoppedAt: Date.now(),
    });
  }

  dispose() {
    if (this.disposed) return;
    this.preserveUnconsumedRestoredInput();
    this.disposed = true;
    this.retrySend = undefined;
    this.scopeRevision++;
    this.disposeAbortController.abort();
    this.scopeAbortController.abort();
    this.cancelRequest();
    this.historyRequestSeq++;
    this.historyAbortController?.abort();
    for (const listener of this.listeners) listener();
    this.listeners.clear();
  }

  async dispatch(action: AIChatAction) {
    if (this.disposed) return;
    switch (action.type) {
      case 'initialize':
        await this.initialize(action.scope ?? this.snapshot.scope);
        return;
      case 'setScope':
        await this.setScope(action.scope);
        return;
      case 'refreshHistory':
        await this.refreshHistory(action.signal);
        return;
      case 'openSession':
        await this.openSession(action.sessionId);
        return;
      case 'openSessionObject': {
        const seq = this.cancelRequest();
        if (seq === this.requestSeq) this.openSessionObject(action.session);
        return;
      }
      case 'closeTab':
        await this.closeTab(action.tabId);
        return;
      case 'createNewSession':
        await this.createNewSession(action.pinned);
        return;
      case 'togglePinActiveSession':
        await this.togglePinActiveSession();
        return;
      case 'send':
        await this.prepareSend(action)();
        return;
      case 'retry':
        await this.retry(action.onCompleted, action.asNew);
        return;
      case 'setRetrySource': {
        const { key, isIncluded, item } = action;
        const { sourceCheck } = this.getRetrySend()?.prepared ?? {};
        if (sourceCheck?.setIncluded(key, isIncluded, item))
          this.commit(this.withdrawRefusal());
        return;
      }
      case 'stop':
        this.stop();
        return;
      case 'deleteSession':
        await this.deleteSession(action.sessionId);
        return;
      case 'clearError':
        this.commit({ status: 'idle', error: null });
        return;
      case 'setComposerText':
        this.updateComposer({ text: action.text });
        return;
      case 'setReasoning':
        this.updateComposer({ reasoning: action.reasoning });
        return;
      case 'setRouteTarget':
        this.updateComposer({ routeTargetId: action.routeTargetId });
        return;
      case 'addAttachment':
        this.updateComposerAttachments([
          ...this.composerAttachments,
          { value: action.attachment },
        ]);
        return;
      case 'removeAttachment': {
        const removed = this.composerAttachments[action.index];
        if (!removed) return;
        this.updateComposerAttachments(
          this.composerAttachments.filter((_, index) => index !== action.index),
          {
            scopeSelection: {
              ...this.snapshot.composer.scopeSelection,
              items: this.snapshot.composer.scopeSelection.items.filter(
                item => this.getScopeSelectorKey(item) !== removed.selectorKey
              ),
            },
          }
        );
        return;
      }
      case 'addScopeSelector':
        this.addScopeSelector(action.item);
        return;
      case 'removeScopeSelector':
        this.removeScopeSelector(action.item);
        return;
      case 'addFocusSelector':
        this.updateComposer({
          focus: {
            items: this.mergeSelectors(
              this.snapshot.composer.focus.items,
              action.item
            ),
          },
        });
        return;
      case 'removeFocusSelector':
        this.updateComposer({
          focus: {
            items: this.snapshot.composer.focus.items.filter(
              item =>
                this.getScopeSelectorKey(item) !==
                this.getScopeSelectorKey(action.item)
            ),
          },
        });
        return;
    }
  }

  private createInitialSnapshot(scope: AIChatScope): AIChatSnapshot {
    const draft = createDraftTab(scope);
    return {
      scope,
      readiness: 'initializing',
      activeSessionId: null,
      activeTabId: draft.id,
      tabs: [draft],
      sessions: [],
      history: {
        currentDoc: [],
        recent: [],
        loading: false,
        error: null,
      },
      messages: [],
      status: 'idle',
      error: null,
      composer: createInitialComposerState(),
      navigationRequest: null,
      uiPolicy: this.createUiPolicy('idle', [draft], draft.id),
    };
  }

  private commit(patch: Partial<AIChatSnapshot>) {
    if (this.disposed) return;
    const next = {
      ...this.snapshot,
      ...patch,
    };
    this.snapshot = {
      ...next,
      uiPolicy: this.createUiPolicy(
        next.status,
        next.tabs,
        next.activeTabId,
        next.messages.length > 0
      ),
    };
    const retrySources = this.getRetrySend()?.prepared.sourceCheck?.list();
    if (retrySources !== this.snapshot.retrySources)
      this.snapshot = { ...this.snapshot, retrySources };
    const sentItems = this.getSentItems();
    if (sentItems !== this.snapshot.sentItems)
      this.snapshot = { ...this.snapshot, sentItems };
    this.listeners.forEach(listener => listener());
  }

  private createUiPolicy(
    status: AIChatStatus,
    tabs: AIChatTab[],
    activeTabId: string | null,
    hasVisibleMessages = false
  ): AIChatSnapshot['uiPolicy'] {
    const activeTab = tabs.find(tab => tab.id === activeTabId);
    const isGenerating = status === 'loading' || status === 'transmitting';
    return {
      showDraftTab: activeTab?.kind === 'draft',
      canCreateNewSession:
        activeTab?.kind === 'session' &&
        (activeTab.hasMessages || hasVisibleMessages) &&
        !isGenerating,
      canCloseActiveTab: activeTab?.kind === 'session' && tabs.length > 1,
      canPinActiveSession: activeTab?.kind === 'session',
      canSend: !isGenerating,
    };
  }

  private getScopeKey(scope: AIChatScope) {
    switch (scope.kind) {
      case 'doc':
        return `${scope.kind}:${scope.workspaceId}:${scope.docId}`;
      case 'workspace':
        return `${scope.kind}:${scope.workspaceId}`;
      case 'fork':
        return `${scope.kind}:${scope.workspaceId}:${scope.parentSessionId}:${scope.latestMessageId ?? ''}:${scope.docId ?? ''}`;
      case 'chat-block':
        return `${scope.kind}:${scope.workspaceId}:${scope.docId}:${scope.blockId}:${scope.parentSessionId ?? ''}:${scope.latestMessageId ?? ''}`;
      case 'playground':
        return `${scope.kind}:${scope.workspaceId}:${scope.docId ?? ''}:${scope.parentSessionId ?? ''}:${scope.latestMessageId ?? ''}`;
    }
  }

  private markActiveTabHasMessages(tabs: AIChatTab[]) {
    return tabs.map(tab =>
      tab.kind === 'session' && tab.id === this.snapshot.activeTabId
        ? { ...tab, hasMessages: true }
        : tab
    );
  }

  private async initialize(scope: AIChatScope) {
    this.preserveUnconsumedRestoredInput();
    this.retrySend = undefined;
    const revision = ++this.scopeRevision;
    const previousScope = this.scopeAbortController;
    this.scopeAbortController = new AbortController();
    this.composerTextRevision++;
    this.composerAttachments = [];
    this.snapshot = this.createInitialSnapshot(scope);
    const seq = this.cancelRequest();
    previousScope.abort();
    if (
      this.disposed ||
      seq !== this.requestSeq ||
      revision !== this.scopeRevision
    )
      return;
    this.historyRequestSeq++;
    const previousHistory = this.historyAbortController;
    this.historyAbortController = null;
    previousHistory?.abort();
    if (this.disposed || seq !== this.requestSeq) return;
    const initial = this.beginInitialSession(scope);
    if (seq !== this.requestSeq || initial.signal.aborted) return;
    this.commit({
      readiness: 'initializing',
    });
    let session: CopilotChatHistoryFragment | null | undefined;
    try {
      session = await initial.promise;
    } catch (error) {
      if (seq === this.requestSeq) {
        this.commit({
          readiness: 'ready',
          status: 'error',
          error: this.toError(error),
        });
      }
      return;
    }
    if (seq !== this.requestSeq || initial.signal.aborted) return;
    if (!session) {
      const draft = this.options.strategy.createDraftSession(scope);
      this.commit({
        readiness: 'ready',
        tabs: [draft],
        sessions: [],
        activeTabId: draft.id,
        activeSessionId: null,
        messages: [],
      });
      return;
    }
    this.openSessionObject(session);
  }

  private async setScope(scope: AIChatScope) {
    await this.initialize(scope);
  }

  private async ensureSession(signal: AbortSignal) {
    signal.throwIfAborted();
    const activeSessionId = this.snapshot.activeSessionId;
    if (activeSessionId) {
      return (
        this.snapshot.sessions.find(
          session => session.sessionId === activeSessionId
        ) ??
        this.options.request.getSession(
          this.snapshot.scope.workspaceId,
          activeSessionId,
          signal
        )
      );
    }
    const scopeKey = this.getScopeKey(this.snapshot.scope);
    if (
      !this.createSessionPromise ||
      this.createSessionPromiseKey !== scopeKey
    ) {
      this.createSessionPromiseKey = scopeKey;
      const pending = this.options.strategy
        .createSession(this.snapshot.scope, this.options.request, {}, signal)
        .finally(() => {
          if (this.createSessionPromise === pending) {
            this.createSessionPromise = null;
            this.createSessionPromiseKey = null;
          }
        });
      this.createSessionPromise = pending;
    }
    return this.createSessionPromise;
  }

  private resetLastAssistantMessage(messages: AIChatMessage[]) {
    return messages.map((message, index) =>
      index === messages.length - 1 && message.role === 'assistant'
        ? this.createMessage('assistant', '')
        : message
    );
  }

  private getLastUserMessage() {
    return this.snapshot.messages.findLast(message => message.role === 'user');
  }

  private async activateEditorContext(sessionId: string, signal: AbortSignal) {
    try {
      signal.throwIfAborted();
      await this.options.request.activateEditor?.(sessionId, signal);
      signal.throwIfAborted();
      return this.options.request.getActiveEditorContext();
    } catch {
      if (!signal.aborted)
        console.warn('AI chat editor connection is unavailable.');
      return undefined;
    }
  }

  private captureSend(options: AIChatSendOptions) {
    const composer = this.snapshot.composer;
    const isolated = options.contextMode === 'isolated';
    const scopeItems = isolated ? [] : composer.scopeSelection.items;
    const focusItems = isolated ? [] : composer.focus.items;
    const content = options.input ?? (isolated ? '' : composer.text);
    const contexts = options.contexts
      ? structuredClone(options.contexts)
      : undefined;
    const composerAttachments = this.composerAttachments;
    const extraAttachments = [...(options.attachments ?? [])];
    const blobIds = [...(options.selectedSources?.blobIds ?? [])];
    const reasoning = options.reasoning ?? composer.reasoning;
    const toolsConfig = structuredClone(
      options.toolsConfig ?? composer.toolsConfig
    );
    const routeTargetId = options.routeTargetId ?? composer.routeTargetId;
    const focusSelectors = focusItems
      .map(item => this.selectorInput(item))
      .filter(selector => selector !== null);
    const selectedSourceIds = [...(options.selectedSources?.docIds ?? [])];
    /** Everything that depends on which sources belong to the message. */
    const select = (plan?: AIChatSourcePlan) => {
      const items = plan
        ? scopeItems.filter(item => plan.items.has(item))
        : scopeItems;
      const docIds = plan?.docIds ?? selectedSourceIds;
      const scopeSelectors = items
        .map(item => {
          const name = plan?.items.get(item)?.name;
          return this.selectorInput(
            name && item.kind !== 'file' && item.kind !== 'blob'
              ? { ...item, name }
              : item
          );
        })
        .filter(selector => selector !== null);
      for (const docId of docIds) {
        if (
          !scopeSelectors.some(
            selector => selector.kind === 'document' && selector.id === docId
          )
        )
          scopeSelectors.push({ kind: 'document', id: docId, name: undefined });
      }
      const removedKeys = new Set(
        scopeItems
          .filter(item => !items.includes(item))
          .map(item => this.getScopeSelectorKey(item))
      );
      const sentAttachments = isolated
        ? []
        : composerAttachments.filter(
            ({ selectorKey }) =>
              selectorKey === undefined || !removedKeys.has(selectorKey)
          );
      const attachments = [
        ...sentAttachments.map(({ value }) => value),
        ...extraAttachments,
      ];
      for (const blobId of plan?.blobIds ?? blobIds) {
        if (!attachments.includes(blobId)) attachments.push(blobId);
      }
      const removedDocs = new Set([
        ...selectedSourceIds,
        ...scopeItems.flatMap(item =>
          item.kind === 'doc' ? [item.docId] : []
        ),
      ]);
      for (const { id } of scopeSelectors) removedDocs.delete(id);
      return {
        plan,
        selection: plan ? plan.selection : options.sourceCheck?.selection,
        scopeSelectors,
        attachments,
        contexts: contexts?.docs
          ? {
              ...contexts,
              docs: contexts.docs.filter(
                ({ docId }) => !removedDocs.has(docId)
              ),
            }
          : contexts,
        selectedDocIds: [
          ...[...items, ...focusItems].flatMap(item => {
            switch (item.kind) {
              case 'doc':
                return [item.docId];
              case 'tag':
              case 'collection':
                return [...(plan?.items.get(item)?.docIds ?? item.docIds)];
              default:
                return [];
            }
          }),
          ...docIds,
        ],
      };
    };
    const { attachments, contexts: _contexts, ...selection } = select();
    const prepared = {
      isolated,
      withEditor: options.withEditor ?? !isolated,
      composerTextRevision: this.composerTextRevision,
      content,
      onPersisted: options.onPersisted,
      onBeforeStream: options.onBeforeStream,
      onDelivered: options.onDelivered,
      isPersisted: false,
      isAttempted: false,
      sourceCheck: options.sourceCheck,
      scopeItems,
      composerAttachments,
      ...selection,
      focusSelectors,
      options: {
        input: content,
        contexts,
        attachments,
        reasoning,
        toolsConfig,
        routeTargetId,
        isRootSession: options.isRootSession,
        where: options.where,
        control: options.control,
        attachmentPreviews: options.attachmentPreviews
          ? [...options.attachmentPreviews]
          : undefined,
        userInfo: options.userInfo ? { ...options.userInfo } : undefined,
      },
    };
    return Object.assign(prepared, {
      applyPlan(plan: AIChatSourcePlan) {
        const { attachments, contexts, ...selection } = select(plan);
        Object.assign(prepared, selection);
        Object.assign(prepared.options, { attachments, contexts });
      },
    });
  }

  /** The last question, until its answer is complete. */
  private getQuestion() {
    const retry = this.retrySend;
    if (
      retry &&
      (!retry.isScopeCurrent() ||
        retry.sessionId !== this.snapshot.activeSessionId ||
        retry.userMessage !== this.getLastUserMessage())
    )
      this.retrySend = undefined;
    return this.retrySend;
  }

  /** The last question while no answer has started. */
  private getRetrySend() {
    const question = this.getQuestion();
    return question?.isDelivered ? undefined : question;
  }

  /** Tells for how long the chat shows this question with its own Retry. */
  captureQuestion() {
    const prepared = this.getRetrySend()?.prepared;
    return () => !!prepared && this.getRetrySend()?.prepared === prepared;
  }

  /** The sources of the unanswered question, if they came from the composer. */
  getComposerQuestion() {
    const { isolated, sourceCheck } = this.getRetrySend()?.prepared ?? {};
    return isolated ? undefined : sourceCheck;
  }

  /** From here on the draft must not keep what the question was sent with. */
  private markQuestionSaved(seq: number) {
    if (seq !== this.requestSeq) return;
    this.isQuestionSaved = true;
    this.commit({});
  }

  /** The server knows how the answer goes that an earlier page asked for. */
  private async followAnswer(sessionId: string) {
    if (this.snapshot.messages.at(-1)?.role !== 'user') return;
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    const { workspaceId } = this.snapshot.scope;
    const withAnswer = [
      ...this.snapshot.messages,
      this.createMessage('assistant', ''),
    ];
    for (;;) {
      // Without a connection it asks again.
      const answer = await this.options.request
        .getAnswer(sessionId, undefined, signal)
        .catch(() => 'silent' as const);
      if (seq !== this.requestSeq) return;
      if (!answer) return;
      if (answer !== 'silent' && answer.state !== 'running') {
        // It can have ended since the chat was loaded.
        const session = await this.options.request
          .getSession(workspaceId, sessionId, signal)
          .catch(() => undefined);
        if (seq !== this.requestSeq) return;
        if (session?.messages?.at(-1)?.role === 'assistant') {
          this.openSessionObject(session);
        } else if (answer.state === 'stopped') {
          this.commit({ status: 'success', messages: withAnswer });
        } else {
          const error = answer.error ?? new NoAnswerYetError();
          this.commit({ status: 'error', error, messages: withAnswer });
        }
        return;
      }
      if (answer !== 'silent') {
        const { answerId } = answer;
        this.answer = answerId ? { sessionId, answerId } : undefined;
        if (this.snapshot.status !== 'loading')
          this.commit({ status: 'loading', messages: withAnswer });
      }
      await new Promise(resolve => setTimeout(resolve, ANSWER_POLL));
      if (seq !== this.requestSeq) return;
    }
  }

  getAnswer(message: AICreatedMessage, signal?: AbortSignal) {
    const { sessionId, messageId } = message;
    return this.options.request.getAnswer(sessionId, messageId, signal);
  }

  /** The same array until it changes, because this runs for every chunk. */
  private getSentItems() {
    const question = this.isQuestionSaved ? this.getQuestion() : undefined;
    if (!question || this.snapshot.uiPolicy.canSend) return;
    const items = this.selectSentItems(question);
    const { sentItems } = this.snapshot;
    return sentItems?.length === items.length &&
      items.every((item, index) => item === sentItems[index])
      ? sentItems
      : items;
  }

  /**
   * What the composer holds of a question. An equal source that was selected
   * later is for the next one.
   */
  private selectSentItems({
    prepared,
    message,
  }: NonNullable<typeof this.retrySend>) {
    if (prepared.isolated) return [];
    const { sourceCheck, scopeItems } = prepared;
    const plan = message ? message.plan : prepared.plan;
    return this.snapshot.composer.scopeSelection.items.filter(item =>
      sourceCheck && plan
        ? sourceCheck.isSent(item, plan)
        : scopeItems.includes(item)
    );
  }

  /**
   * Retry was refused because the sources had changed. Once they are the same
   * again it works, so what went wrong before is shown instead.
   */
  private withdrawRefusal(): Partial<AIChatSnapshot> {
    const { message, prepared } = this.getRetrySend() ?? {};
    if (
      !(this.snapshot.error instanceof SentSourcesChangedError) ||
      message?.selection !== prepared?.sourceCheck?.selection
    )
      return {};
    const error = message?.failure ?? null;
    return { status: error ? 'error' : 'success', error };
  }

  /** Takes what an answered question sent out of the composer. */
  private consumeComposer(
    question: NonNullable<typeof this.retrySend>
  ): AIChatSnapshot['composer'] {
    const { composer } = this.snapshot;
    const { prepared } = question;
    if (prepared.isolated) return composer;
    const { composerAttachments } = prepared;
    const clearText =
      this.composerTextRevision === prepared.composerTextRevision;
    if (clearText) this.composerTextRevision++;
    const sent = new Set(this.selectSentItems(question));
    const sentKeys = new Set(
      Array.from(sent, item => this.getScopeSelectorKey(item))
    );
    this.composerAttachments = this.composerAttachments.filter(attachment =>
      attachment.selectorKey === undefined
        ? !composerAttachments.includes(attachment)
        : !sentKeys.has(attachment.selectorKey)
    );
    return {
      ...composer,
      text: clearText ? '' : composer.text,
      attachments: this.composerAttachments.map(({ value }) => value),
      scopeSelection: {
        ...composer.scopeSelection,
        items: composer.scopeSelection.items.filter(item => !sent.has(item)),
        syncing: false,
        error: null,
      },
    };
  }

  private async send(
    options: AIChatSendOptions,
    retryExisting = false,
    onAccepted?: () => void,
    onCompleted?: () => void | Promise<void>,
    retained?: ReturnType<AIChatRuntime['captureSend']>,
    message?: CreatedChatMessage
  ) {
    const prepared = retained ?? this.captureSend(options);
    const { content, focusSelectors, sourceCheck } = prepared;
    if (!content.trim() || !(retryExisting || this.snapshot.uiPolicy.canSend))
      return;
    // Stop left it in the input, and nobody else has it: the next question takes
    // its place, or it would be on the screen until the chat is loaded again.
    const unsent = this.getRetrySend();
    const kept =
      unsent?.isStopped && !unsent.message && !unsent.prepared.isolated
        ? this.snapshot.messages.slice(
            0,
            this.snapshot.messages.lastIndexOf(unsent.userMessage)
          )
        : this.snapshot.messages;
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    this.commit({
      readiness: 'ready',
      status: 'loading',
      error: null,
      messages: retryExisting
        ? this.resetLastAssistantMessage(this.snapshot.messages)
        : [
            ...kept,
            this.createMessage('user', content, {
              attachments: prepared.options.attachmentPreviews,
              ...prepared.options.userInfo,
            }),
            this.createMessage('assistant', ''),
          ],
    });
    if (signal.aborted || seq !== this.requestSeq) return;
    const userMessage = this.getLastUserMessage();
    if (!userMessage) return;
    const retryState: NonNullable<typeof this.retrySend> = {
      prepared,
      userMessage,
      sessionId: this.snapshot.activeSessionId,
      isScopeCurrent: this.captureScope(),
      message,
    };
    this.retrySend = retryState;
    // The caller resolved the sources for the first attempt.
    const isRepeated = prepared.isAttempted;
    prepared.isAttempted = true;
    let isRequested = false;
    const confirmDelivery = () => {
      if (retryState.isDelivered) return;
      retryState.isDelivered = true;
      this.reportDelivered(prepared);
    };
    try {
      signal.throwIfAborted();
      onAccepted?.();
    } catch {
      if (!signal.aborted) console.warn('AI chat acceptance callback failed.');
    }
    const resolveSources = async () => {
      if (!sourceCheck) return;
      const plan = await sourceCheck.resolve(signal);
      signal.throwIfAborted();
      prepared.applyPlan(plan);
      assertSameSources(message, prepared.selection);
    };
    try {
      signal.throwIfAborted();
      if (isRepeated) await resolveSources();
      const session = await this.ensureSession(signal);
      if (seq !== this.requestSeq) return;
      if (!session) {
        this.commit({ status: 'error', error: new Error('Session not found') });
        return;
      }
      retryState.sessionId = session.sessionId;
      if (!this.snapshot.activeSessionId) {
        this.openSessionObject(session, true);
      }
      const liveEditorContext = prepared.withEditor
        ? await this.activateEditorContext(session.sessionId, signal)
        : undefined;
      if (seq !== this.requestSeq) return;
      for (;;) {
        if (prepared.scopeSelectors.length || focusSelectors.length) {
          if (!prepared.isolated)
            this.updateScopeSelection({ syncing: true, error: null });
          signal.throwIfAborted();
          await this.options.request.waitForSelectedSources(
            [...new Set(prepared.selectedDocIds)],
            signal
          );
          if (seq !== this.requestSeq) return;
          if (!prepared.isolated) this.updateScopeSelection({ syncing: false });
        }
        signal.throwIfAborted();
        // The user can still change the sources while they are prepared.
        if (sourceCheck?.selection === prepared.selection) break;
        await resolveSources();
      }
      sourceCheck?.assertPresent();
      // The order of a chat is the one in which the server adds the questions.
      for (const stopped of stoppedQuestions.list({
        sessionId: session.sessionId,
      })) {
        const outcome = await stoppedQuestions.keep(
          this.options.request,
          stopped
        );
        if (outcome === 'gone' || outcome === 'unsupported') {
          this.restoreUnsentQuestion({
            input: stopped.input,
            docId: stopped.docId,
            messageId: stopped.messageId,
          });
        }
      }
      signal.throwIfAborted();
      isRequested = true;
      // The same message is answered, so nothing reports that it was created.
      if (message) this.markQuestionSaved(seq);
      if (seq !== this.requestSeq) return;
      const answerId = crypto.randomUUID();
      this.answer = { sessionId: session.sessionId, answerId };
      const stream = (await this.options.request.executeAction('chat', {
        ...prepared.options,
        answerId,
        workspaceId: this.snapshot.scope.workspaceId,
        docId:
          'docId' in this.snapshot.scope
            ? this.snapshot.scope.docId
            : undefined,
        sessionId: session.sessionId,
        scopeSelectors: prepared.scopeSelectors,
        focusSelectors,
        liveEditorContext,
        messageId: message?.messageId,
        onBeforeStream: prepared.onBeforeStream,
        onMessageCreated: (messageId: string) => {
          // Stopped while the server replied: the input still has the question.
          if (signal.aborted || this.getRetrySend() !== retryState) return;
          retryState.message = {
            sessionId: session.sessionId,
            messageId,
            selection: prepared.selection,
            plan: prepared.plan,
          };
          if (!prepared.isPersisted) {
            prepared.isPersisted = true;
            const { plan } = prepared;
            Promise.resolve()
              .then(() => {
                if (
                  retryState.isScopeCurrent() &&
                  this.getLastUserMessage() === retryState.userMessage
                )
                  return prepared.onPersisted?.(plan);
              })
              .catch(() =>
                console.warn('AI chat persistence callback failed.')
              );
          }
          this.markQuestionSaved(seq);
        },
        stream: true,
        signal,
      })) as AsyncIterable<string>;

      for await (const chunk of stream) {
        if (seq !== this.requestSeq) return;
        confirmDelivery();
        this.appendAssistantContent(chunk);
        if (seq !== this.requestSeq) return;
        this.commit({ status: 'transmitting' });
      }
      if (seq !== this.requestSeq) return;
      confirmDelivery();
      this.retrySend = undefined;
      this.commit({
        status: 'success',
        tabs: this.markActiveTabHasMessages(this.snapshot.tabs),
        composer: this.consumeComposer(retryState),
      });
      await this.refreshLastMessageId(session.sessionId, signal).catch(() => {
        if (!signal.aborted)
          console.warn('AI chat message metadata could not be refreshed.');
      });
      if (seq !== this.requestSeq) return;
      await this.bindActiveSessionToDoc(signal).catch(() => {
        if (!signal.aborted)
          console.warn('AI chat session metadata could not be updated.');
      });
      await this.notifyCompleted(seq, signal, onCompleted);
    } catch (error) {
      if (seq !== this.requestSeq) return;
      const resolved = this.toError(error);
      if (isRequested && retryState.message)
        retryState.message = { ...retryState.message, failure: resolved };
      if (!prepared.isolated)
        this.updateScopeSelection({ syncing: false, error: resolved });
      if (seq !== this.requestSeq) return;
      this.commit({ status: 'error', error: resolved });
    }
  }

  private reportDelivered({
    onDelivered,
  }: ReturnType<AIChatRuntime['captureSend']>) {
    Promise.resolve()
      .then(() => onDelivered?.())
      .catch(() => console.warn('AI chat delivery callback failed.'));
  }

  withdrawMessage(message: AICreatedMessage, signal?: AbortSignal) {
    return this.options.request.withdrawMessage(message, signal);
  }

  /**
   * A connection can fail after the message was created and before its answer
   * started. Creating it again could duplicate it, and regenerating could
   * replace the previous answer, so the server decides which one applies.
   * Returns undefined when that is still unknown.
   */
  private async checkDelivery(
    retained: NonNullable<typeof this.retrySend>
  ): Promise<AIWithdrawOutcome | undefined> {
    const { message } = retained;
    if (!message) return 'withdrawn';
    if (message.isAccepted) return 'accepted';
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    this.commit({
      status: 'loading',
      error: null,
      messages: this.resetLastAssistantMessage(this.snapshot.messages),
    });
    try {
      signal.throwIfAborted();
      const { sessionId, messageId } = message;
      const outcome =
        (await this.keepStopped(messageId)) ??
        (await this.withdrawMessage({ sessionId, messageId }, signal));
      if (seq !== this.requestSeq || this.getRetrySend() !== retained) return;
      if (outcome === 'missing')
        throw new GeneralNetworkError('This chat no longer exists.');
      if (outcome === 'withdrawn') retained.message = undefined;
      if (outcome === 'accepted') {
        // Its sources stay listed until an answer starts to use them.
        retained.message = { ...message, isAccepted: true };
        this.reportDelivered(retained.prepared);
      }
      return outcome;
    } catch (error) {
      if (seq !== this.requestSeq) return;
      this.commit({ status: 'error', error: this.toError(error) });
      return;
    }
  }

  private async retry(onCompleted?: () => void | Promise<void>, asNew = false) {
    if (!this.snapshot.uiPolicy.canSend) {
      return;
    }
    const retained = this.getRetrySend();
    if (asNew) {
      if (!retained) return;
      const { prepared } = retained;
      // The inbox keeps following the first message, which may still arrive.
      prepared.onBeforeStream = undefined;
      prepared.onDelivered = undefined;
      await this.send(
        prepared.options,
        false,
        undefined,
        onCompleted,
        prepared
      );
      return;
    }
    if (retained) {
      const outcome = await this.checkDelivery(retained);
      if (!outcome) return;
      if (outcome !== 'accepted') {
        await this.send(
          retained.prepared.options,
          true,
          undefined,
          onCompleted,
          retained.prepared,
          retained.message
        );
        return;
      }
    }
    if (!this.snapshot.activeSessionId) {
      const lastUserMessage = this.getLastUserMessage();
      if (lastUserMessage) {
        await this.send(
          { input: lastUserMessage.content },
          true,
          undefined,
          onCompleted
        );
      }
      return;
    }
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    const question = this.getQuestion();
    let isRequested = false;
    this.commit({
      status: 'loading',
      error: null,
      messages: this.resetLastAssistantMessage(this.snapshot.messages),
    });
    try {
      const liveEditorContext = await this.activateEditorContext(
        this.snapshot.activeSessionId,
        signal
      );
      if (seq !== this.requestSeq) return;
      assertSameSources(
        retained?.message,
        retained?.prepared.sourceCheck?.selection
      );
      isRequested = true;
      this.markQuestionSaved(seq);
      if (seq !== this.requestSeq) return;
      const answerId = crypto.randomUUID();
      this.answer = { sessionId: this.snapshot.activeSessionId, answerId };
      const stream = (await this.options.request.executeAction('chat', {
        workspaceId: this.snapshot.scope.workspaceId,
        sessionId: this.snapshot.activeSessionId,
        answerId,
        liveEditorContext,
        retry: true,
        stream: true,
        signal,
      })) as AsyncIterable<string>;
      for await (const chunk of stream) {
        if (seq !== this.requestSeq) return;
        if (question) question.isDelivered = true;
        this.appendAssistantContent(chunk);
        if (seq !== this.requestSeq) return;
        this.commit({ status: 'transmitting' });
      }
      if (seq === this.requestSeq) {
        this.retrySend = undefined;
        this.commit({
          status: 'success',
          ...(question ? { composer: this.consumeComposer(question) } : {}),
        });
        await this.refreshLastMessageId(
          this.snapshot.activeSessionId,
          signal
        ).catch(() => {
          if (!signal.aborted)
            console.warn('AI chat message metadata could not be refreshed.');
        });
        if (seq !== this.requestSeq) return;
        await this.bindActiveSessionToDoc(signal).catch(() => {
          if (!signal.aborted)
            console.warn('AI chat session metadata could not be updated.');
        });
        await this.notifyCompleted(seq, signal, onCompleted);
      }
    } catch (error) {
      if (seq !== this.requestSeq) return;
      const resolved = this.toError(error);
      if (isRequested && question?.message)
        question.message = { ...question.message, failure: resolved };
      this.commit({ status: 'error', error: resolved });
    }
  }

  private async notifyCompleted(
    sequence: number,
    signal: AbortSignal,
    callback?: () => void | Promise<void>
  ) {
    if (
      signal.aborted ||
      sequence !== this.requestSeq ||
      this.snapshot.status !== 'success'
    )
      return;
    try {
      await callback?.();
    } catch {
      if (!signal.aborted)
        console.warn('AI chat completion could not be saved.');
    }
  }

  /** Asks the server again once the connection is back, if it is broken now. */
  private async repeatAtServer<Result>(ask: () => Promise<Result>) {
    const { signal } = this.disposeAbortController;
    let failures = 0;
    for (let asked = 1; ; asked++) {
      signal.throwIfAborted();
      let pause = ANSWER_POLL;
      try {
        return await ask();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        const isOffline =
          error instanceof GeneralNetworkError && error.disconnected;
        if (!isOffline) pause = STOP_PAUSES[failures++];
        if (
          error instanceof UnauthorizedError ||
          pause === undefined ||
          asked === STOP_ATTEMPTS
        )
          throw error;
      }
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, pause);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  private currentDocId() {
    return 'docId' in this.snapshot.scope
      ? this.snapshot.scope.docId
      : undefined;
  }

  private mergeRestoredText(existing: string, text: string) {
    const trimmed = text.trim();
    if (!trimmed) return existing;
    if (!existing.trim()) return text;
    if (existing.trim() === trimmed) return existing;
    return `${existing}\n\n${text}`;
  }

  consumeRestoredInput(id: string) {
    if (this.snapshot.restoredInput?.id !== id) return false;
    this.commit({ restoredInput: undefined });
    return true;
  }

  /**
   * Restores a stopped question that could not be persisted in chat (older
   * server without `/keep`, or expired/withdrawn/invalid submission) back into
   * the composer and removes its dead unsent bubble from the chat list.
   */
  private restoreUnsentQuestion(question: {
    input?: string;
    docId?: string;
    userMessage?: AIChatMessage;
    messageId?: string;
    sessionId?: string;
  }) {
    if (this.disposed) return;
    let messages = this.snapshot.messages;
    const targetUser =
      question.userMessage ??
      (question.messageId &&
      this.retrySend?.message?.messageId === question.messageId
        ? this.retrySend.userMessage
        : undefined);
    let removedBubble = false;
    if (targetUser) {
      const index = messages.lastIndexOf(targetUser);
      if (index !== -1) {
        const next = messages[index + 1];
        const removeCount =
          next?.role === 'assistant' &&
          !next.content &&
          !next.streamObjects?.length
            ? 2
            : 1;
        messages = [
          ...messages.slice(0, index),
          ...messages.slice(index + removeCount),
        ];
        removedBubble = true;
      }
      if (this.retrySend?.userMessage === targetUser) {
        this.retrySend = undefined;
      }
    } else if (
      question.input?.trim() &&
      (!question.sessionId ||
        question.sessionId === this.snapshot.activeSessionId)
    ) {
      // Find an unsent placeholder pair matching this stopped question's text.
      const index = messages.findLastIndex(
        (msg, idx) =>
          msg.role === 'user' &&
          !msg.id &&
          msg.content === question.input &&
          messages[idx + 1]?.role === 'assistant' &&
          !messages[idx + 1].content &&
          !messages[idx + 1].streamObjects?.length
      );
      if (index !== -1) {
        messages = [...messages.slice(0, index), ...messages.slice(index + 2)];
        removedBubble = true;
      }
    }

    const patch: Partial<AIChatSnapshot> = {};
    if (removedBubble) {
      patch.messages = messages;
      if (this.snapshot.status === 'success') patch.status = 'idle';
    }

    const text = question.input;
    if (text?.trim()) {
      const currentDoc = this.currentDocId();
      if (question.docId && currentDoc && question.docId !== currentDoc) {
        stoppedQuestions.markPendingRestore({
          workspaceId: this.snapshot.scope.workspaceId,
          docId: question.docId,
          sessionId: question.sessionId ?? '',
          messageId: question.messageId ?? crypto.randomUUID(),
          input: text,
          stoppedAt: Date.now(),
        });
      } else {
        const mergedPending = this.mergeRestoredText(
          this.snapshot.restoredInput?.text ?? '',
          text
        );
        const mergedComposer = this.mergeRestoredText(
          this.snapshot.composer.text,
          text
        );
        if (mergedComposer !== this.snapshot.composer.text) {
          this.composerTextRevision++;
          patch.composer = {
            ...this.snapshot.composer,
            text: mergedComposer,
          };
        }
        patch.restoredInput = {
          id: crypto.randomUUID(),
          text: mergedPending,
          docId: question.docId ?? currentDoc,
        };
      }
    }

    if (Object.keys(patch).length) this.commit(patch);
  }

  /** One attempt for a question that Stop has not added to its chat yet. */
  private async keepStopped(messageId: string) {
    const stopped = stoppedQuestions.find(messageId);
    if (!stopped) return;
    const outcome = await stoppedQuestions.keep(this.options.request, stopped);
    if (outcome === 'kept') return 'accepted';
    if (outcome === 'gone') return 'withdrawn';
    return outcome === 'missing' ? outcome : undefined;
  }

  /** What an earlier page could not finish after Stop, before a chat is read. */
  private keepEarlier(workspaceId: string, signal?: AbortSignal) {
    for (const text of stoppedQuestions.consumePendingRestores(
      workspaceId,
      this.currentDocId()
    )) {
      this.restoreUnsentQuestion({ input: text, docId: this.currentDocId() });
    }
    const stopped = stoppedQuestions.list({ workspaceId });
    if (!stopped.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    return Promise.race([
      Promise.allSettled(
        stopped.map(question =>
          stoppedQuestions
            .keep(this.options.request, question, { stopFirst: true })
            .then(outcome => {
              if (outcome === 'gone' || outcome === 'unsupported') {
                if (this.disposed) {
                  stoppedQuestions.markPendingRestore(question);
                } else {
                  this.restoreUnsentQuestion({
                    input: question.input,
                    docId: question.docId,
                    messageId: question.messageId,
                    sessionId: question.sessionId,
                  });
                }
              }
            })
        )
      ),
      new Promise<void>(resolve => {
        if (signal?.aborted) {
          resolve();
          return;
        }
        timer = setTimeout(resolve, KEEP_WAIT);
        onAbort = () => resolve();
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]).finally(() => {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    });
  }

  /**
   * The input gave the question away when the server got it, but its chat only
   * has it once an answer was asked for. Stop can come between the two, so the
   * question is added to the chat then, without an answer.
   */
  private async keepQuestion(
    question: NonNullable<typeof this.retrySend>,
    { sessionId, messageId }: AICreatedMessage,
    answerId: string | undefined,
    heard: Promise<void>
  ) {
    const docId = this.currentDocId();
    stoppedQuestions.add({
      workspaceId: this.snapshot.scope.workspaceId,
      docId,
      sessionId,
      messageId,
      answerId,
      input: question.prepared.content,
    });
    await heard;
    await this.repeatAtServer(async () => {
      const stopped = stoppedQuestions.find(messageId);
      if (!stopped) return;
      const outcome = await stoppedQuestions.keep(
        this.options.request,
        stopped
      );
      // Retry decided it meanwhile, if it is another message.
      const { message } = question;
      if (message?.messageId !== messageId || message.isAccepted) return;
      if (outcome === 'gone' || outcome === 'unsupported') {
        question.message = undefined;
        this.restoreUnsentQuestion({
          input: question.prepared.content,
          docId,
          userMessage: question.userMessage,
          messageId,
          sessionId,
        });
      }
      if (outcome === 'kept') {
        question.message = { ...message, isAccepted: true };
        this.reportDelivered(question.prepared);
      }
    });
  }

  /** The answer goes on although the page shows that it was stopped. */
  private reportUnheardStop(
    error: unknown,
    seq: number,
    stopped: AIChatMessage | undefined
  ) {
    if (error instanceof UnauthorizedError) {
      // The chat offers to sign in, as after any other request.
      if (seq === this.requestSeq) this.commit({ status: 'error', error });
      return;
    }
    // Retry replaces the message, and ends its answer itself.
    this.commit({
      messages: this.snapshot.messages.map(message => {
        if (message !== stopped || message.role !== 'assistant') return message;
        const { content, streamObjects } = message;
        const text = content
          ? [{ type: 'text-delta', textDelta: content }]
          : [];
        return {
          ...message,
          streamObjects: [
            ...(streamObjects ?? text),
            { type: 'notice', notice: 'stop-unheard' },
          ],
        };
      }),
    });
  }

  private stop() {
    const { answer } = this;
    const isAnswering = !this.snapshot.uiPolicy.canSend;
    const stopped = this.snapshot.messages.at(-1);
    const question = this.getRetrySend();
    if (question && isAnswering) question.isStopped = true;
    const seq = this.cancelRequest();
    const heard =
      answer && isAnswering
        ? this.repeatAtServer(() =>
            this.options.request.stopAnswer(answer.sessionId, answer.answerId)
          )
        : Promise.resolve();
    heard.catch(error => {
      if (!this.disposed) this.reportUnheardStop(error, seq, stopped);
    });
    // Keep in chat (or restore to composer on gone/unsupported) whether Stop
    // hit during send(), during checkDelivery()'s withdrawMessage, or during
    // pre-stream retry setup.
    if (
      question?.message &&
      isAnswering &&
      !question.isDelivered &&
      !question.message.isAccepted &&
      !question.prepared.isolated
    )
      this.keepQuestion(
        question,
        question.message,
        answer?.answerId,
        heard
      ).catch(() => {
        if (!this.disposed)
          // It stays listed, and is added before the chat is used again.
          console.warn('A stopped AI question could not be added to its chat.');
      });
    if (this.disposed || seq !== this.requestSeq) return;
    if (
      this.snapshot.readiness === 'initializing' ||
      this.snapshot.status === 'loading' ||
      this.snapshot.status === 'transmitting'
    ) {
      this.commit({
        readiness: 'ready',
        status:
          this.snapshot.status === 'loading' ||
          this.snapshot.status === 'transmitting'
            ? 'success'
            : this.snapshot.status,
      });
    }
  }

  private async refreshHistory(signal?: AbortSignal) {
    if (signal?.aborted) return;
    const seq = ++this.historyRequestSeq;
    const previous = this.historyAbortController;
    const controller = new AbortController();
    this.historyAbortController = controller;
    const abort = () => controller.abort();
    const cancel = () => {
      if (seq !== this.historyRequestSeq) return;
      this.historyRequestSeq++;
      this.commit({ history: { ...this.snapshot.history, loading: false } });
    };
    signal?.addEventListener('abort', abort, { once: true });
    controller.signal.addEventListener('abort', cancel, { once: true });
    try {
      previous?.abort();
      if (signal?.aborted) controller.abort();
      if (controller.signal.aborted || seq !== this.historyRequestSeq) return;
      this.commit({
        history: { ...this.snapshot.history, loading: true, error: null },
      });
      if (controller.signal.aborted) return;
      const currentDoc =
        this.snapshot.scope.kind === 'doc'
          ? ((await this.options.request.getSessions(
              this.snapshot.scope.workspaceId,
              this.snapshot.scope.docId,
              { action: false, fork: false },
              controller.signal
            )) ?? [])
          : [];
      if (seq !== this.historyRequestSeq) return;
      const recent =
        (await this.options.request.getRecentSessions(
          this.snapshot.scope.workspaceId,
          undefined,
          undefined,
          controller.signal
        )) ?? [];
      if (seq !== this.historyRequestSeq) return;
      this.commit({
        history: {
          currentDoc,
          recent,
          loading: false,
          error: null,
        },
      });
    } catch (error) {
      if (seq !== this.historyRequestSeq) return;
      this.commit({
        history: {
          ...this.snapshot.history,
          loading: false,
          error: error instanceof Error ? error : new Error(String(error)),
        },
      });
    } finally {
      signal?.removeEventListener('abort', abort);
      controller.signal.removeEventListener('abort', cancel);
      if (this.historyAbortController === controller) {
        this.historyAbortController = null;
      }
    }
  }

  private updateComposer(patch: Partial<AIChatSnapshot['composer']>) {
    if ('text' in patch) this.composerTextRevision++;
    this.commit({
      composer: {
        ...this.snapshot.composer,
        ...patch,
      },
    });
  }

  private updateComposerAttachments(
    attachments: readonly ComposerAttachment[],
    patch: Partial<Omit<AIChatSnapshot['composer'], 'attachments'>> = {}
  ) {
    this.composerAttachments = attachments;
    this.updateComposer({
      ...patch,
      attachments: attachments.map(attachment => attachment.value),
    });
  }

  private updateScopeSelection(
    patch: Partial<AIChatSnapshot['composer']['scopeSelection']>
  ) {
    this.updateComposer({
      scopeSelection: {
        ...this.snapshot.composer.scopeSelection,
        ...patch,
      },
    });
  }

  private addScopeSelector(item: AIChatScopeSelector) {
    const selectorKey = this.getScopeSelectorKey(item);
    let attachments = this.composerAttachments.filter(
      attachment => attachment.selectorKey !== selectorKey
    );
    if (item.kind === 'file') {
      attachments = [...attachments, { value: item.file, selectorKey }];
    } else if (item.kind === 'blob') {
      attachments = [...attachments, { value: item.blobId, selectorKey }];
    }
    this.updateComposerAttachments(attachments, {
      scopeSelection: {
        ...this.snapshot.composer.scopeSelection,
        error: null,
        items: this.mergeSelectors(
          this.snapshot.composer.scopeSelection.items,
          item
        ),
      },
    });
  }

  private removeScopeSelector(item: AIChatScopeSelector) {
    const key = this.getScopeSelectorKey(item);
    const attachments = this.composerAttachments.filter(
      attachment => attachment.selectorKey !== key
    );
    this.updateComposerAttachments(attachments, {
      scopeSelection: {
        ...this.snapshot.composer.scopeSelection,
        items: this.snapshot.composer.scopeSelection.items.filter(
          existing => this.getScopeSelectorKey(existing) !== key
        ),
      },
    });
  }

  private mergeSelectors(
    items: AIChatScopeSelector[],
    item: AIChatScopeSelector
  ) {
    const key = this.getScopeSelectorKey(item);
    return [
      ...items.filter(existing => this.getScopeSelectorKey(existing) !== key),
      item.kind === 'tag' || item.kind === 'collection'
        ? { ...item, docIds: [...item.docIds] }
        : { ...item },
    ];
  }

  private selectorInput(item: AIChatScopeSelector) {
    switch (item.kind) {
      case 'doc':
        return { kind: 'document', id: item.docId, name: item.name };
      case 'tag':
        return { kind: 'tag', id: item.tagId, name: item.name };
      case 'collection':
        return { kind: 'collection', id: item.collectionId, name: item.name };
      case 'favorite':
        return { kind: 'favorite', id: item.favoriteId, name: item.name };
      case 'file':
      case 'blob':
        return null;
    }
  }

  private getScopeSelectorKey(item: AIChatScopeSelector) {
    switch (item.kind) {
      case 'doc':
        return `document:${item.docId}`;
      case 'file': {
        const id = item.fileId ?? item.blobId;
        return id ? `file:${id}` : item.file;
      }
      case 'tag':
        return `tag:${item.tagId}`;
      case 'collection':
        return `collection:${item.collectionId}`;
      case 'blob':
        return `blob:${item.blobId}`;
      case 'favorite':
        return `favorite:${item.favoriteId}`;
    }
  }

  /** Reveal a saved history in this panel without cancelling an editor task
   * or moving an unsent draft to a different conversation. */
  revealSavedSession(session: CopilotChatHistoryFragment) {
    const {
      scope,
      readiness,
      status,
      composer,
      history,
      navigationRequest,
      activeSessionId,
    } = this.snapshot;
    if (
      this.disposed ||
      readiness !== 'ready' ||
      (status !== 'idle' && status !== 'success') ||
      navigationRequest ||
      this.pendingSessionId ||
      this.createSessionPromise ||
      this.initialSessionController ||
      this.retrySend ||
      history.loading ||
      scope.workspaceId !== session.workspaceId ||
      (scope.kind !== 'doc' && scope.kind !== 'workspace') ||
      !this.options.strategy.canOpenAsTab(session, scope)
    )
      return false;
    if (activeSessionId === session.sessionId) return true;
    if (
      composer.text ||
      composer.attachments.length ||
      composer.focus.items.length ||
      composer.scopeSelection.items.length ||
      composer.scopeSelection.syncing ||
      this.snapshot.messages.at(-1)?.role === 'user' ||
      session.messages?.at(-1)?.role === 'user'
    )
      return false;
    this.requestSeq++;
    this.openSessionObject(session);
    return this.snapshot.activeSessionId === session.sessionId;
  }

  private async openSession(sessionId: string) {
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    this.pendingSessionId = sessionId;
    this.commit({ readiness: 'ready', status: 'loading', error: null });
    try {
      const earlier = this.keepEarlier(this.snapshot.scope.workspaceId, signal);
      if (earlier) await earlier;
      signal.throwIfAborted();
      const session = await this.options.request.getSession(
        this.snapshot.scope.workspaceId,
        sessionId,
        signal
      );
      if (seq !== this.requestSeq || signal.aborted) return;
      if (session) {
        this.openSessionObject(session);
      } else if (this.snapshot.activeSessionId === sessionId) {
        await this.closeTab(sessionId);
      } else {
        this.commit({
          status: 'idle',
          tabs: this.snapshot.tabs.filter(tab => tab.id !== sessionId),
          sessions: this.snapshot.sessions.filter(
            session => session.sessionId !== sessionId
          ),
        });
      }
    } catch (error) {
      if (seq !== this.requestSeq || signal.aborted) return;
      this.commit({ status: 'error', error: this.toError(error) });
    } finally {
      if (seq === this.requestSeq) this.pendingSessionId = null;
    }
  }

  private openSessionObject(
    session: CopilotChatHistoryFragment,
    preserveMessages = false
  ) {
    if (this.disposed) return;
    const result = this.options.strategy.openSession(
      session,
      this.snapshot.scope
    );
    if (result.type === 'navigate') {
      this.commit({
        readiness: 'ready',
        status: 'idle',
        error: null,
        messages: [],
        navigationRequest: {
          ...result.target,
          resetTabs: true,
        },
        tabs: [],
        sessions: [],
        activeSessionId: null,
        activeTabId: null,
      });
      return;
    }
    const tab = sessionToTab(result.session);
    const existing = this.snapshot.tabs.findIndex(item => item.id === tab.id);
    const tabs =
      existing === -1
        ? [...this.snapshot.tabs.filter(item => item.kind !== 'draft'), tab]
        : this.snapshot.tabs.map(item => (item.id === tab.id ? tab : item));
    const sessionExisting = this.snapshot.sessions.findIndex(
      item => item.sessionId === result.session.sessionId
    );
    const sessions =
      sessionExisting === -1
        ? [...this.snapshot.sessions, result.session]
        : this.snapshot.sessions.map(item =>
            item.sessionId === result.session.sessionId ? result.session : item
          );
    this.commit({
      ...(!preserveMessages
        ? {
            status: 'idle' as const,
            error: null,
            composer: {
              ...this.snapshot.composer,
              scopeSelection: {
                ...this.snapshot.composer.scopeSelection,
                syncing: false,
                error: null,
              },
            },
          }
        : {}),
      tabs,
      sessions,
      readiness: 'ready',
      activeTabId: tab.id,
      activeSessionId: result.session.sessionId,
      navigationRequest: null,
      messages: preserveMessages
        ? this.snapshot.messages
        : ((result.session.messages ?? []) as AIChatMessage[]).slice(),
    });
    if (!preserveMessages) {
      this.followAnswer(result.session.sessionId).catch(() =>
        console.warn('AI chat answer could not be followed.')
      );
    }
  }

  private async closeTab(tabId: string) {
    const tabs = this.snapshot.tabs.filter(tab => tab.id !== tabId);
    const sessions = this.snapshot.sessions.filter(
      session => session.sessionId !== tabId
    );
    if (this.snapshot.activeTabId !== tabId) {
      if (this.pendingSessionId === tabId) {
        const seq = this.cancelRequest();
        if (seq === this.requestSeq)
          this.commit({ tabs, sessions, status: 'idle' });
      } else this.commit({ tabs, sessions });
      return;
    }
    const fallback =
      tabs.at(-1) ??
      this.options.strategy.createDraftSession(this.snapshot.scope);
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    this.commit({
      tabs: tabs.length ? tabs : [fallback],
      sessions,
      readiness: 'ready',
      activeTabId: fallback.id,
      activeSessionId: fallback.kind === 'session' ? fallback.sessionId : null,
      messages: [],
      status: fallback.kind === 'session' ? 'loading' : 'idle',
      error: null,
    });
    if (fallback.kind !== 'session') return;
    try {
      const earlier = this.keepEarlier(this.snapshot.scope.workspaceId, signal);
      if (earlier) await earlier;
      signal.throwIfAborted();
      const session = await this.options.request.getSession(
        this.snapshot.scope.workspaceId,
        fallback.sessionId,
        signal
      );
      if (seq !== this.requestSeq || signal.aborted) return;
      if (session) this.openSessionObject(session);
      else await this.closeTab(fallback.id);
    } catch (error) {
      if (seq !== this.requestSeq || signal.aborted) return;
      this.commit({ status: 'error', error: this.toError(error) });
    }
  }

  private async createNewSession(pinned?: boolean) {
    if (!this.snapshot.uiPolicy.canCreateNewSession) return;
    const { seq, signal } = this.beginRequest();
    if (signal.aborted) return;
    const draft = this.options.strategy.createDraftSession(this.snapshot.scope);
    const existingTabs = this.snapshot.tabs.filter(tab => tab.id !== draft.id);
    const activeTabIndex = existingTabs.findIndex(
      tab => tab.id === this.snapshot.activeTabId
    );
    const insertIndex =
      activeTabIndex === -1 ? existingTabs.length : activeTabIndex + 1;
    const tabs = [
      ...existingTabs.slice(0, insertIndex),
      draft,
      ...existingTabs.slice(insertIndex),
    ];
    this.commit({
      tabs,
      sessions: this.snapshot.sessions,
      readiness: 'ready',
      activeTabId: draft.id,
      activeSessionId: null,
      messages: [],
      status: 'idle',
      error: null,
    });
    if (pinned) {
      try {
        signal.throwIfAborted();
        const session = await this.options.strategy.createSession(
          this.snapshot.scope,
          this.options.request,
          { pinned },
          signal
        );
        if (seq !== this.requestSeq || signal.aborted) return;
        if (session) this.openSessionObject(session);
      } catch (error) {
        if (seq !== this.requestSeq || signal.aborted) return;
        this.commit({ status: 'error', error: this.toError(error) });
      }
    }
  }

  private async togglePinActiveSession() {
    const isCurrent = this.captureScope();
    const activeSessionId = this.snapshot.activeSessionId;
    if (!activeSessionId) return;
    const active = this.snapshot.tabs.find(
      tab => tab.kind === 'session' && tab.sessionId === activeSessionId
    );
    if (!active || active.kind !== 'session') return;
    const nextPinned = !active.pinned;
    try {
      await this.options.request.updateSession(
        {
          sessionId: activeSessionId,
          pinned: nextPinned,
        },
        this.scopeAbortController.signal
      );
    } catch (error) {
      if (!isCurrent()) return;
      throw error;
    }
    if (!isCurrent()) return;
    this.commit({
      tabs: this.snapshot.tabs.map(tab =>
        tab.kind === 'session' && tab.sessionId === activeSessionId
          ? { ...tab, pinned: nextPinned }
          : tab
      ),
      sessions: this.snapshot.sessions.map(session =>
        session.sessionId === activeSessionId
          ? { ...session, pinned: nextPinned }
          : session
      ),
    });
  }

  private async deleteSession(sessionId: string) {
    const isCurrent = this.captureScope();
    if (this.snapshot.activeSessionId === sessionId) this.stop();
    if (!isCurrent()) return;
    try {
      await this.options.request.cleanupSessions(
        {
          workspaceId: this.snapshot.scope.workspaceId,
          docId:
            'docId' in this.snapshot.scope
              ? this.snapshot.scope.docId
              : undefined,
          sessionIds: [sessionId],
        },
        this.scopeAbortController.signal
      );
    } catch (error) {
      if (!isCurrent()) return;
      throw error;
    }
    if (!isCurrent()) return;
    this.historyRequestSeq++;
    this.historyAbortController?.abort();
    if (!isCurrent()) return;
    this.commit({
      history: {
        ...this.snapshot.history,
        currentDoc: this.snapshot.history.currentDoc.filter(
          session => session.sessionId !== sessionId
        ),
        recent: this.snapshot.history.recent.filter(
          session => session.sessionId !== sessionId
        ),
        loading: false,
      },
    });
    if (!isCurrent()) return;
    await this.closeTab(sessionId);
  }

  private async bindActiveSessionToDoc(signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.snapshot.scope.kind !== 'doc' || !this.snapshot.activeSessionId) {
      return;
    }
    const active = this.snapshot.sessions.find(
      session => session.sessionId === this.snapshot.activeSessionId
    );
    if (!active || active.docId === this.snapshot.scope.docId) {
      return;
    }
    const seq = this.requestSeq;
    const scope = this.snapshot.scope;
    await this.options.request.updateSession(
      {
        sessionId: active.sessionId,
        docId: scope.docId,
      },
      signal
    );
    if (
      seq !== this.requestSeq ||
      this.snapshot.activeSessionId !== active.sessionId
    )
      return;
    const session = await this.options.request.getSession(
      scope.workspaceId,
      active.sessionId,
      signal
    );
    if (
      seq !== this.requestSeq ||
      this.snapshot.activeSessionId !== active.sessionId
    )
      return;
    if (session) {
      this.openSessionObject(session, true);
    }
  }

  private createMessage(
    role: AIChatMessage['role'],
    content: string,
    options: Partial<AIChatMessage> = {}
  ): AIChatMessage {
    return {
      id: '',
      role,
      content,
      createdAt: new Date().toISOString(),
      ...options,
    };
  }

  private appendAssistantContent(content: string) {
    const messages = this.snapshot.messages.slice();
    const last = messages.at(-1);
    if (last?.role === 'assistant') {
      const streamObject = this.parseStreamObject(content);
      messages[messages.length - 1] = {
        ...last,
        ...(streamObject
          ? {
              streamObjects: this.mergeStreamObjects([
                ...(last.streamObjects ?? []),
                streamObject,
              ]),
            }
          : { content: last.content + content }),
      };
    }
    this.commit({ messages });
  }

  private parseStreamObject(content: string): unknown | null {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        'type' in parsed &&
        typeof (parsed as { type?: unknown }).type === 'string'
      ) {
        return parsed;
      }
    } catch {
      return null;
    }
    return null;
  }

  private mergeStreamObjects(chunks: unknown[]): unknown[] {
    return chunks.reduce<unknown[]>((acc, curr) => {
      if (!curr || typeof curr !== 'object' || !('type' in curr)) {
        return acc;
      }
      const current = curr as {
        type: string;
        textDelta?: string;
        toolCallId?: string;
        toolName?: string;
      };
      const previous = acc.at(-1) as
        | {
            type?: string;
            textDelta?: string;
          }
        | undefined;
      if (
        (current.type === 'reasoning' || current.type === 'text-delta') &&
        previous?.type === current.type
      ) {
        acc[acc.length - 1] = {
          ...previous,
          textDelta: `${previous.textDelta ?? ''}${current.textDelta ?? ''}`,
        };
        return acc;
      }
      if (current.type === 'tool-result') {
        const index = acc.findIndex(item => {
          if (!item || typeof item !== 'object') return false;
          const existing = item as {
            type?: string;
            toolCallId?: string;
            toolName?: string;
          };
          return (
            existing.type === 'tool-call' &&
            existing.toolCallId === current.toolCallId &&
            existing.toolName === current.toolName
          );
        });
        if (index !== -1) {
          acc[index] = curr;
          return acc;
        }
      }
      acc.push(curr);
      return acc;
    }, []);
  }

  private async refreshLastMessageId(
    sessionId: string | null,
    signal: AbortSignal
  ) {
    signal.throwIfAborted();
    const seq = this.requestSeq;
    if (!sessionId) return;
    const last = this.snapshot.messages.at(-1);
    if (!last || last.id) return;
    const historyIds = await this.options.request.histories.ids(
      this.snapshot.scope.workspaceId,
      'docId' in this.snapshot.scope ? this.snapshot.scope.docId : undefined,
      { sessionId, withMessages: true },
      signal
    );
    if (
      seq !== this.requestSeq ||
      this.snapshot.activeSessionId !== sessionId ||
      this.snapshot.messages.at(-1) !== last
    )
      return;
    const lastId = historyIds?.[0]?.messages?.at(-1)?.id;
    if (!lastId) return;
    const messages = this.snapshot.messages.slice();
    messages[messages.length - 1] = {
      ...last,
      id: lastId,
    };
    this.commit({ messages });
  }

  private toError(error: unknown) {
    return error instanceof Error ? error : new Error(String(error));
  }
}
