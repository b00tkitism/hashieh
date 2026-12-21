import type { Desktop } from '../types/preload';

export function claimDesktop() {
  const preload = window as Window & {
    __takePluginHost?: () => Desktop | undefined;
  };
  const api = preload.__takePluginHost?.();
  if (!api) {
    throw new Error('Desktop plugin host unavailable');
  }
  return api;
}
