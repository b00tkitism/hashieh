import type { Lifetime } from './lifetime';

export function networkAPI(
  lifetime: Lifetime,
  check: (capability: string) => void
) {
  return {
    fetch: (url: string, init?: RequestInit) => {
      check('net');
      const signal = init?.signal
        ? AbortSignal.any([lifetime.signal, init.signal])
        : lifetime.signal;
      return fetch(url, { ...init, signal });
    },
  };
}
