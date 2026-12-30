/** Launch intents can reach the WebView just before the activity resumes.
 * Only wait for this visible document, never a later tab or a new page. */
export async function awaitNativeVisibility(
  signal: AbortSignal,
  page: Document | undefined = globalThis.document,
  timeout = 3000
) {
  if (signal.aborted) return false;
  if (!page || page.visibilityState !== 'hidden') return true;
  return new Promise<boolean>(resolve => {
    const finish = () => {
      clearTimeout(timer);
      page.removeEventListener('visibilitychange', changed);
      signal.removeEventListener('abort', finish);
      resolve(!signal.aborted && page.visibilityState === 'visible');
    };
    const changed = () => {
      if (page.visibilityState === 'visible') finish();
    };
    const timer = setTimeout(finish, timeout);
    page.addEventListener('visibilitychange', changed);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
    else changed();
  });
}
