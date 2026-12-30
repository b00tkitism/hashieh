import type { CopilotChatHistoryFragment } from '@affine/graphql';

import type { AICreatedMessage } from '../request/copilot-client';
import type {
  AIChatRetrySource,
  AIChatScope,
  AIChatScopeSelector,
} from './state';

/** What may be sent of the sources that were selected for a message. */
export type AIChatSourcePlan = {
  /** The selected sources that still belong to the message. */
  readonly items: ReadonlyMap<
    AIChatScopeSelector,
    { readonly name?: string; readonly docIds?: readonly string[] }
  >;
  /** What still belongs to it from `selectedSources`. */
  readonly docIds: readonly string[];
  readonly blobIds: readonly string[];
  /** The `selection` of the check that all of this belongs to. */
  readonly selection: string;
  /** The keys of all of this, as `list` has them. */
  readonly keys: ReadonlySet<string>;
};

export interface AIChatSourceCheck {
  /** Identifies what belongs to the message now. */
  readonly selection: string;
  /** What belongs to the message now. The same array until that changes. */
  list(): readonly AIChatRetrySource[];
  /**
   * Takes one source out or back in. Returns whether anything changed. `item` is
   * what the composer holds of a source that comes back.
   */
  setIncluded(
    key: string,
    isIncluded: boolean,
    item?: AIChatScopeSelector
  ): boolean;
  /**
   * Whether the composer still holds this source as part of the message. An equal
   * source that was selected for the next message does not count.
   */
  isHeld(
    key: string,
    items: readonly AIChatScopeSelector[],
    contextKeys: ReadonlySet<string>
  ): boolean;
  /**
   * Whether the plan sent what the composer holds as this item. An equal source
   * that was selected for the next message is another item.
   */
  isSent(item: AIChatScopeSelector, plan: AIChatSourcePlan): boolean;
  /** Rejects when a source is unavailable or its state is unknown. */
  resolve(signal: AbortSignal): Promise<AIChatSourcePlan>;
  /** Throws when a checked source is known to be gone. Never waits. */
  assertPresent(): void;
}

export type AIChatSendOptions = {
  input?: string;
  /**
   * The caller resolves it before the first attempt, where it can still keep the
   * message back. The runtime repeats it for every retry.
   */
  sourceCheck?: AIChatSourceCheck;
  contextMode?: 'composer' | 'isolated';
  /** Also for an isolated question: the AI can use the open editor. */
  withEditor?: boolean;
  /** Called with the sources that the saved message has. */
  onPersisted?: (plan?: AIChatSourcePlan) => void | Promise<void>;
  /** Awaited before the server can add the message to the chat. */
  onBeforeStream?: (message: AICreatedMessage) => void | Promise<void>;
  /** The server is answering, so the message is part of the chat. */
  onDelivered?: () => void | Promise<void>;
  contexts?: Partial<NonNullable<BlockSuitePresets.ChatOptions['contexts']>>;
  attachments?: (string | Blob | File)[];
  selectedSources?: {
    docIds: readonly string[];
    blobIds: readonly string[];
  };
  attachmentPreviews?: string[];
  isRootSession?: boolean;
  where?: BlockSuitePresets.TrackerWhere;
  control?: BlockSuitePresets.TrackerControl;
  reasoning?: boolean;
  toolsConfig?: unknown;
  routeTargetId?: string;
  userInfo?: {
    userId?: string;
    userName?: string;
    avatarUrl?: string;
  };
};

export type AIChatAction =
  | { type: 'initialize'; scope?: AIChatScope }
  | { type: 'setScope'; scope: AIChatScope }
  | { type: 'refreshHistory'; signal?: AbortSignal }
  | {
      type: 'openSession';
      sessionId: string;
    }
  | {
      type: 'openSessionObject';
      session: CopilotChatHistoryFragment;
    }
  | { type: 'closeTab'; tabId: string }
  | { type: 'createNewSession'; pinned?: boolean }
  | { type: 'togglePinActiveSession' }
  | { type: 'deleteSession'; sessionId: string }
  | { type: 'clearError' }
  | { type: 'setComposerText'; text: string }
  | { type: 'setReasoning'; reasoning: boolean }
  | { type: 'setRouteTarget'; routeTargetId?: string }
  | { type: 'addAttachment'; attachment: string | Blob | File }
  | { type: 'removeAttachment'; index: number }
  | { type: 'addScopeSelector'; item: AIChatScopeSelector }
  | { type: 'removeScopeSelector'; item: AIChatScopeSelector }
  | { type: 'addFocusSelector'; item: AIChatScopeSelector }
  | { type: 'removeFocusSelector'; item: AIChatScopeSelector }
  | ({
      type: 'send';
      onAccepted?: () => void;
      onCompleted?: () => void | Promise<void>;
    } & AIChatSendOptions)
  | {
      type: 'retry';
      messageId: string;
      /**
       * Sends the question again instead of the message the server already has.
       * Only the user can decide this, because the chat can then show both.
       */
      asNew?: boolean;
      onCompleted?: () => void | Promise<void>;
    }
  | {
      /** The user took a source out of the unanswered question, or back in. */
      type: 'setRetrySource';
      key: string;
      isIncluded: boolean;
      /** What the composer holds of it now. */
      item?: AIChatScopeSelector;
    }
  | { type: 'stop' };
