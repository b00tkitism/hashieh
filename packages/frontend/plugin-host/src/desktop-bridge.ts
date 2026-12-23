import type { Desktop } from '../types/preload';
import type { PageWork } from './unsaved-work';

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

/** Tell the main process what to do before it closes this page. */
export function reportPageWork(work: PageWork) {
  const { __apis } = window as Window & {
    __apis?: { ui: { setUnsavedWork(work: PageWork): Promise<void> } };
  };
  __apis?.ui.setUnsavedWork(work).catch(console.error);
}
