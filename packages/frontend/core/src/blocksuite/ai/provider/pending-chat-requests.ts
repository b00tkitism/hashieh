import type {
  AIDraftService,
  AIDraftState,
} from '@affine/core/modules/ai-button/services/ai-draft';
import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import {
  copyDraftContext,
  emptyDraftContext,
} from '@affine/core/modules/ai-button/services/ai-draft-context';
import {
  AI_PENDING_LIMITS,
  type AIPendingIdentity,
} from '@affine/core/modules/ai-button/services/ai-pending-storage';

import {
  getAIRequestService,
  hasAIRequestService,
} from '../runtime/request/provider';
import type { AIRequestService } from '../runtime/request/service';
import { extractSelectedContent } from '../utils/extract';
import { AIAppEvents } from './ai-app-events';
import type { AIChatParams } from './ai-provider';
import { pendingActivity } from './pending-activity';

export type PendingChatRetention = {
  /** Settles once this tab holds a detached copy. A rejection kept nothing. */
  readonly captured: Promise<void>;
  /** Settles once the request is saved. A captured request survives failure. */
  readonly saved: Promise<AIPendingIdentity>;
};

type Binding = {
  readonly drafts: AIDraftService;
  readonly workspaceId: string;
  readonly requestService: AIRequestService;
  readonly controller: AbortController;
  readonly writes: WeakMap<AIChatParams, PendingChatRetention>;
};

let binding: Binding | undefined;
const capturing = new Set<Promise<void>>();

function current(owner: Binding) {
  return (
    binding === owner &&
    !owner.controller.signal.aborted &&
    hasAIRequestService() &&
    getAIRequestService() === owner.requestService
  );
}

async function capture(owner: Binding, request: AIChatParams) {
  const { host, input, pendingRequest } = request;
  const store = host.store;
  const workspaceId = store?.workspace?.id;
  const docId = store?.id;
  const sourceCurrent = () =>
    host.store === store &&
    host.isConnected !== false &&
    store?.id === docId &&
    store?.workspace?.id === workspaceId;
  if (
    !current(owner) ||
    !pendingRequest ||
    typeof input !== 'string' ||
    !docId ||
    workspaceId !== owner.workspaceId ||
    !sourceCurrent()
  ) {
    throw new Error('Pending AI request ownership is unavailable');
  }
  const inbox = owner.drafts.createDraft(
    workspaceId,
    docId,
    AIAppEvents.userInfo.value?.id ?? null
  ).pending;
  const signal = AbortSignal.any([inbox.signal, owner.controller.signal]);
  signal.throwIfAborted();
  const supplied = request.context;
  const selected =
    supplied ??
    (await withDraftAbort(extractSelectedContent(host, signal), signal));
  const payload: AIDraftState = {
    ...emptyDraftContext(),
    ...copyDraftContext(selected ?? {}),
    input,
    quote: selected?.quote ?? '',
    markdown: selected?.markdown ?? '',
    images: [...(selected?.images ?? [])],
  };
  if (
    !current(owner) ||
    !inbox.isCurrent() ||
    host.store !== store ||
    store.id !== docId ||
    store.workspace.id !== workspaceId ||
    (supplied == null && !sourceCurrent())
  ) {
    throw new DOMException('Pending AI request owner changed', 'AbortError');
  }
  // Throws before the first await when this tab cannot hold another request.
  pendingActivity.announce(pendingRequest.id, host);
  let saving: Promise<void>;
  try {
    saving = inbox.retain(pendingRequest, payload);
  } catch (error) {
    pendingActivity.end(pendingRequest.id);
    throw error;
  }
  return { saved: saving.then(() => pendingRequest) };
}

function refused(error: Error): PendingChatRetention {
  const captured = Promise.reject(error);
  captured.catch(() => {});
  const saved = Promise.reject(error);
  saved.catch(() => {});
  return { captured, saved };
}

export function retainPendingChatRequest(
  request: AIChatParams
): PendingChatRetention {
  const owner = binding;
  if (!owner || !current(owner))
    return refused(new Error('Pending AI request storage is unavailable'));
  const existing = owner.writes.get(request);
  if (existing) return existing;
  if (capturing.size >= AI_PENDING_LIMITS.requests)
    return refused(new Error('Pending AI request preparation is full'));
  const retaining = capture(owner, request);
  const captured = retaining.then(() => undefined);
  const retention: PendingChatRetention = {
    captured,
    saved: retaining.then(({ saved }) => saved),
  };
  retention.saved.catch(() => {});
  owner.writes.set(request, retention);
  capturing.add(captured);
  captured.then(
    () => {
      capturing.delete(captured);
    },
    () => {
      capturing.delete(captured);
      if (owner.writes.get(request) === retention) owner.writes.delete(request);
    }
  );
  return retention;
}

export function bindPendingChatRequests(
  drafts: AIDraftService,
  workspaceId: string,
  requestService: AIRequestService,
  onRefused: () => void
) {
  const owner: Binding = {
    drafts,
    workspaceId,
    requestService,
    controller: new AbortController(),
    writes: new WeakMap(),
  };
  binding?.controller.abort();
  binding = owner;
  const subscription = AIAppEvents.requestSendWithChat.subscribe(request => {
    if (!request || !current(owner)) return;
    const accountId = AIAppEvents.userInfo.value?.id ?? null;
    // It is also sent if it can only be kept in memory.
    retainPendingChatRequest(request).captured.catch(() => {
      if (
        current(owner) &&
        (AIAppEvents.userInfo.value?.id ?? null) === accountId
      )
        onRefused();
    });
  });
  return () => {
    subscription.unsubscribe();
    owner.controller.abort();
    if (binding === owner) binding = undefined;
  };
}
