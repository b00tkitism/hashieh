import { randomId } from './random-id';

const key = 'affine-plugin-presence-tab';
/** Before the ID of a page that has not closed. */
const alive = 'open:';

/**
 * Names this tab, also after a reload, so others can tell that it is back.
 *
 * The browser copies sessionStorage into tabs that a page opens, and into
 * duplicates. So a page marks its ID until it closes, and one that starts with
 * a marked ID takes another. Only a crash, or unloading in the background, also
 * leaves the mark. The browser then reloads the page.
 *
 * Call this when the page starts. A later reload must not find a copied ID.
 */
export function claimTab() {
  let id = randomId();
  const save = (value: string) => {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Private modes can refuse storage. Then a reload is a new tab.
    }
  };
  try {
    const saved = sessionStorage.getItem(key);
    if (saved && (!saved.startsWith(alive) || wasCutOff())) {
      id = saved.replace(alive, '');
    }
  } catch {
    // As above.
  }
  save(alive + id);
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => save(id));
    // The browser can also bring back the page as it was.
    window.addEventListener('pageshow', () => save(alive + id));
  }
  return id;
}

function wasCutOff() {
  const [navigation] = performance.getEntriesByType('navigation');
  return (
    (navigation as PerformanceNavigationTiming | undefined)?.type ===
      'reload' ||
    // Only Chromium has it.
    (document as { wasDiscarded?: boolean }).wasDiscarded === true
  );
}
