import type { CopilotChatHistoryFragment } from '@affine/graphql';

import type { AICreatedMessage } from '../request/copilot-client';
import type { AIChatScope, AIChatScopeSelector } from './state';

export type AIChatSendOptions = {
  input?: string;
  contextMode?: 'composer' | 'isolated';
  onPersisted?: () => void | Promise<void>;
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
      onCompleted?: () => void | Promise<void>;
    }
  | { type: 'stop' };
