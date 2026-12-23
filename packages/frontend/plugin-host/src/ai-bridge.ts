import type { PluginAIBridge } from '../types/ai';
import type { Host } from './host';

let bridge: PluginAIBridge | undefined;

export function setPluginAIHost(host: Host | undefined) {
  bridge = host
    ? {
        accountId: () => host.aiAccount,
        list(identity) {
          try {
            return host.ai.list(identity);
          } catch {
            return [];
          }
        },
        invoke: (identity, id, revision, args) =>
          host.ai.invoke(identity, id, revision, args),
        proposal(id) {
          const state = host.proposals?.state(id);
          return (
            state ?? { id, status: host.proposals?.outcome(id) ?? 'unknown' }
          );
        },
        outcomes: sessionId => host.proposals?.ofSession(sessionId) ?? [],
        review: id => host.proposals?.review(id),
        cancel: (clientId, sessionId) =>
          host.proposals?.cancel(clientId, sessionId),
        endSession: sessionId => host.proposals?.endSession(sessionId),
        subscribe(listener) {
          const tools = host.ai.changes.subscribe(listener);
          const updates = host.updates.subscribe(listener);
          const proposals = host.proposals?.changes.subscribe(listener);
          return () => {
            tools();
            updates();
            proposals?.();
          };
        },
      }
    : undefined;
}

export function getPluginAI(): PluginAIBridge | undefined {
  return bridge;
}
