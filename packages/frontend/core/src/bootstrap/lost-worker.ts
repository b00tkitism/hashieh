import { notifyAppLeave } from './app-leave';

const RELOADED_AT = 'worker-lost-at';

/**
 * Without its worker the app cannot read a note, and the page would stay empty.
 * What the app has already sent to a worker cannot be sent to another one, so the
 * page is loaded once more. If the file is still missing, the page itself shows a
 * sentence and a button to reload.
 */
export function reloadWithoutWorker(
  worker: Worker | SharedWorker,
  url: string
) {
  const target: EventTarget = worker;
  target.addEventListener('error', event => {
    // An error of the code in the worker, which did load.
    if (event instanceof ErrorEvent) return;
    loadAgain(url).catch(() => {
      window.dispatchEvent(new Event('app-start-failed'));
    });
  });
}

async function loadAgain(url: string) {
  const reloadedAt = Number(sessionStorage.getItem(RELOADED_AT));
  const elapsed = Date.now() - reloadedAt;
  if (reloadedAt > 0 && elapsed >= 0 && elapsed < 60_000) {
    throw new Error('The worker is lost again');
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  const response = await fetch(url, { cache: 'reload' });
  if (!response.ok) throw new Error(response.statusText);
  await response.blob();
  sessionStorage.setItem(RELOADED_AT, String(Date.now()));
  await notifyAppLeave();
  location.reload();
}
