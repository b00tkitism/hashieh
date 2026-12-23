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
        proposal: id => host.proposals?.state(id),
        review: id => host.proposals?.review(id),
        cancel: (clientId, sessionId) =>
          host.proposals?.cancel(clientId, sessionId),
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
