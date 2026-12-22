import type { Workspace } from '../../core/src/modules/workspace';
import type { AIAdapter } from './ai';

export function lazyAI(getWorkspace: () => Workspace): AIAdapter {
  let pending: Promise<AIAdapter> | undefined;
  const load = () =>
    (pending ??= import('./ai-adapter')
      .then(module => module.affineAI(getWorkspace))
      .catch(error => {
        pending = undefined;
        throw error;
      }));
  return {
    availability: async (scope, signal) =>
      (await load()).availability(scope, signal),
    async *stream(input, scope, signal) {
      yield* (await load()).stream(input, scope, signal);
    },
  };
}
