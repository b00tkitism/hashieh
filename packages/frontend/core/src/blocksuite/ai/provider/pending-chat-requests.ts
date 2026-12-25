import type {
  AIDraftService,
  AIDraftState,
} from '@affine/core/modules/ai-button/services/ai-draft';
import {
  copyDraftContext,
  emptyDraftContext,
} from '@affine/core/modules/ai-button/services/ai-draft-context';
import type { EditorHost } from '@blocksuite/affine/std';

import {
  getAIRequestService,
  hasAIRequestService,
} from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { AIAppEvents } from './ai-app-events';
import type { AIChatParams } from './ai-provider';
import { pendingActivity } from './pending-activity';

/** A question that no failure can lose any more. Only the person can delete it. */
export type KeptQuestion = {
  /** Its selection is ready. */
  readonly fill: (context: AIChatParams['context']) => void;
  /** The first chat of its doc that is ready sends it. */
  readonly send: () => void;
  /** The chat of its doc offers to send it. */
  readonly leave: () => void;
  /** The person took it back, or a chat has it in its input now. */
  readonly discard: () => void;
};

type Binding = {
  readonly drafts: AIDraftService;
  readonly workspaceId: string;
  readonly requestService: AIRequestService;
  readonly controller: AbortController;
};

let binding: Binding | undefined;

function current(owner: Binding) {
  return (
    binding === owner &&
    !owner.controller.signal.aborted &&
    hasAIRequestService() &&
    getAIRequestService() === owner.requestService
  );
}

function toPayload(
  input: string,
  context: AIChatParams['context']
): AIDraftState {
  return {
    ...emptyDraftContext(),
    ...copyDraftContext(context ?? {}),
    input,
    quote: context?.quote ?? '',
    markdown: context?.markdown ?? '',
    images: [...(context?.images ?? [])],
  };
}

/**
 * Stores what a person typed before anything that takes time or can fail.
 * Throws if that is impossible: then the text only exists where it was typed.
 */
export function keepQuestion(
  host: EditorHost,
  input: string,
  quote: string
): KeptQuestion {
  const owner = binding;
  const { id: docId, workspace } = host.store;
  if (
    !owner ||
    !current(owner) ||
    host.isConnected === false ||
    !docId ||
    workspace.id !== owner.workspaceId
  )
    throw new Error('Pending AI request storage is unavailable');
  const identity = { id: crypto.randomUUID(), createdAt: Date.now() };
  const { id } = identity;
  const { pending: inbox } = owner.drafts.createDraft(
    owner.workspaceId,
    docId,
    AIAppEvents.userInfo.value?.id ?? null
  );
  pendingActivity.prepare(id, host);
  // It stays in memory, and is sent from there, if it cannot be saved.
  const inMemory = () => {};
  try {
    inbox.retain(identity, toPayload(input, { quote }), true).catch(inMemory);
  } catch (error) {
    pendingActivity.end(id);
    throw error;
  }
  const leave = () => pendingActivity.end(id);
  return {
    fill(context) {
      inbox.amend(identity, toPayload(input, context)).catch(inMemory);
    },
    send: () => pendingActivity.announce(id, host),
    leave,
    discard() {
      inbox
        .read(id)
        .then(item => item && inbox.discard(id, item.revision))
        .catch(() => console.warn('AI question could not be discarded.'))
        .finally(leave);
    },
  };
}

export function bindPendingChatRequests(
  drafts: AIDraftService,
  workspaceId: string,
  requestService: AIRequestService
) {
  const owner: Binding = {
    drafts,
    workspaceId,
    requestService,
    controller: new AbortController(),
  };
  binding?.controller.abort();
  binding = owner;
  return () => {
    owner.controller.abort();
    if (binding === owner) binding = undefined;
  };
}
