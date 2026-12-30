import type { Lifetime } from './lifetime';

type Counters = {
  retries: number;
  waiting: number;
  dropped: number;
};

// Keep this dependency light. Lifetime also serves the boot and editor bundles.
// A call in flight retains only its original counters after an account switch.
const active = new WeakMap<Lifetime, () => Counters>();

export function installRuntimeCounters(
  lifetime: Lifetime,
  account: () => string,
  session: () => AbortSignal
) {
  let scope:
    | { owner: string; workspace: AbortSignal; counts: Counters }
    | undefined;
  const sample = () => {
    const owner = account();
    const workspace = session();
    if (owner !== scope?.owner || workspace !== scope.workspace) {
      scope = {
        owner,
        workspace,
        counts: { retries: 0, waiting: 0, dropped: 0 },
      };
    }
    return scope.counts;
  };
  active.set(lifetime, sample);
  lifetime.signal.addEventListener('abort', () => active.delete(lifetime), {
    once: true,
  });
  return sample;
}

export const runtimeCounters = (lifetime: Lifetime) => active.get(lifetime)?.();
