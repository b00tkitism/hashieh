import type { Workspace } from '../../core/src/modules/workspace';
import type { AIAdapter } from './ai';

export function lazyAI(getWorkspace: () => Workspace): AIAdapter {
  let pending: Promise<AIAdapter> | undefined;
  let loaded: AIAdapter | undefined;
  /** Each starts one listener. They wait here until there is an adapter. */
  const waiting = new Set<(adapter: AIAdapter) => void>();
  const load = () =>
    (pending ??= import('./ai-adapter')
      .then(module => {
        loaded = module.affineAI(getWorkspace);
        for (const start of waiting) start(loaded);
        waiting.clear();
        return loaded;
      })
      .catch(error => {
        pending = undefined;
        throw error;
      }));
  return {
    availability: async (...args) => (await load()).availability(...args),
    selectedModel: signal => loaded?.selectedModel?.(signal),
    models: async (scope, signal) =>
      (await (await load()).models?.(scope, signal)) ?? [],
    async *stream(input, scope, signal) {
      yield* (await load()).stream(input, scope, signal);
    },
    async *chat(input, scope, signal) {
      yield* (await load()).chat?.(input, scope, signal) ?? [];
    },
    quota: async (scope, signal) => (await load()).quota?.(scope, signal),
    search: async (query, limit, scope, signal) =>
      (await (await load()).search?.(query, limit, scope, signal)) ?? [],
    openChat: async (input, signal) =>
      (await (await load()).openChat?.(input, signal)) ?? false,
    problem: scope => loaded?.problem?.(scope),
    watch(listener) {
      let stop: (() => void) | undefined;
      const start = (adapter: AIAdapter) => {
        stop = adapter.watch?.(listener);
      };
      if (loaded) {
        start(loaded);
      } else {
        waiting.add(start);
        // Offline, the next request tries again and starts the listener.
        load().then(listener, () => {});
      }
      return () => {
        waiting.delete(start);
        stop?.();
      };
    },
  };
}
