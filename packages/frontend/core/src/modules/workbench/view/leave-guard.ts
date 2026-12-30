import type { MemoryHistory } from 'history';

// Each pane has an independent history. A browser Back event reaches the
// outer router before this history, so both need the same pending decision.
type ConfirmLeave = (closing?: boolean) => boolean;
const guards = new WeakMap<MemoryHistory, ConfirmLeave>();

export function blockViewNavigation(
  history: MemoryHistory,
  approve: ConfirmLeave
) {
  if (guards.has(history)) throw new Error('View navigation already guarded');
  const release = () => {
    if (guards.get(history) !== check) return;
    stop();
    guards.delete(history);
  };
  const check = (closing = false) => {
    if (!approve(closing)) return false;
    if (!closing) release();
    return true;
  };
  const stop = history.block(({ action, location, retry }) => {
    if (action === 'POP' && history.location === location) return;
    if (check()) retry();
  });
  guards.set(history, check);
  return release;
}

export function blockBrowserNavigation(history: MemoryHistory) {
  return guards.get(history)?.() === false;
}

export function blockViewClose(history: MemoryHistory) {
  return guards.get(history)?.(true) === false;
}
