import type { AIRequestService } from './service';

let currentRequestService: AIRequestService | null = null;
let currentWorkspaceId: string | undefined;
const listeners = new Set<() => void>();

export function setAIRequestService(
  service: AIRequestService | null,
  workspaceId?: string
) {
  currentRequestService = service;
  currentWorkspaceId = service ? workspaceId : undefined;
  const snapshot = Array.from(listeners);
  for (const listener of snapshot) {
    listener();
  }
}

export function getAIRequestWorkspaceId() {
  return currentWorkspaceId;
}

export function watchAIRequestService(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAIRequestService() {
  if (!currentRequestService) {
    throw new Error('AIRequestService is not initialized');
  }
  return currentRequestService;
}

export function hasAIRequestService() {
  return !!currentRequestService;
}
