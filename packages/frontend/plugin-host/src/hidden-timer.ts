// Browsers wake the timers of a tab that stays hidden only once a minute. Those
// of a worker go on, and so do messages from it.
const script = (ms: number) =>
  `setInterval(() => postMessage(0), ${JSON.stringify(ms)})`;

/**
 * Call `beat` about every `ms` while the page is hidden, and when it is shown
 * again. While it is visible, ordinary timers are enough.
 */
export function whileHidden(ms: number, beat: () => void) {
  if (typeof document === 'undefined') {
    return () => {};
  }
  let worker: Worker | undefined;
  let url: string | undefined;
  const stop = () => {
    worker?.terminate();
    worker = undefined;
    if (url) {
      URL.revokeObjectURL(url);
      url = undefined;
    }
  };
  const changed = () => {
    stop();
    if (!document.hidden) {
      beat();
      return;
    }
    try {
      url = URL.createObjectURL(
        new Blob([script(ms)], { type: 'text/javascript' })
      );
      worker = new Worker(url, { name: 'plugin-presence' });
      worker.onmessage = beat;
    } catch (error) {
      console.warn('Presence can lapse while this tab is hidden', error);
    }
  };
  document.addEventListener('visibilitychange', changed);
  if (document.hidden) {
    changed();
  }
  return () => {
    document.removeEventListener('visibilitychange', changed);
    stop();
  };
}
