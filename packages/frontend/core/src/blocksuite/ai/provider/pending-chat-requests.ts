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

type Binding = {
  readonly drafts: AIDraftService;
  readonly workspaceId: string;
  readonly requestService: AIRequestService;
  readonly controller: AbortController;
  readonly writes: WeakMap<AIChatParams, Promise<AIPendingIdentity>>;
};

let binding: Binding | undefined;
const active = new Set<Promise<AIPendingIdentity>>();

function current(owner: Binding) {
  return (
    binding === owner &&
    !owner.controller.signal.aborted &&
    hasAIRequestService() &&
    getAIRequestService() === owner.requestService
  );
}

async function retain(owner: Binding, request: AIChatParams) {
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
  await inbox.enqueue(pendingRequest, payload);
  return pendingRequest;
}

export function retainPendingChatRequest(request: AIChatParams) {
  const owner = binding;
  if (!owner || !current(owner))
    return Promise.reject(
      new Error('Pending AI request storage is unavailable')
    );
  const existing = owner.writes.get(request);
  if (existing) return existing;
  if (active.size >= AI_PENDING_LIMITS.requests)
    return Promise.reject(new Error('Pending AI request preparation is full'));
  const writing = retain(owner, request);
  owner.writes.set(request, writing);
  active.add(writing);
  writing.then(
    () => {
      active.delete(writing);
    },
    () => {
      active.delete(writing);
      if (owner.writes.get(request) === writing) owner.writes.delete(request);
    }
  );
  return writing;
}

export function bindPendingChatRequests(
  drafts: AIDraftService,
  workspaceId: string,
  requestService: AIRequestService,
  onFailure: () => void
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
    retainPendingChatRequest(request).catch(() => {
      if (
        current(owner) &&
        (AIAppEvents.userInfo.value?.id ?? null) === accountId
      )
        onFailure();
    });
  });
  return () => {
    subscription.unsubscribe();
    owner.controller.abort();
    if (binding === owner) binding = undefined;
  };
}
