export const APP_LEAVE_EVENT = 'affine:app-leave';

export type AppLeaveEventDetail = {
  waitUntil: (promise: Promise<unknown>) => void;
};

function dispatchAppLeave(): Promise<unknown>[] {
  const pending: Promise<unknown>[] = [];
  if (
    typeof globalThis.dispatchEvent !== 'function' ||
    typeof CustomEvent !== 'function'
  ) {
    return pending;
  }
  try {
    globalThis.dispatchEvent(
      new CustomEvent<AppLeaveEventDetail>(APP_LEAVE_EVENT, {
        detail: {
          waitUntil(promise) {
            pending.push(Promise.resolve(promise));
          },
        },
      })
    );
  } catch {
    // Never block an app-initiated reload or navigation.
  }
  return pending;
}

/**
 * Tells listeners on this page that the app itself is reloading or leaving,
 * and waits for any short flush they register via `detail.waitUntil`.
 */
export async function notifyAppLeave(): Promise<void> {
  const pending = dispatchAppLeave();
  if (pending.length) {
    await Promise.allSettled(pending);
  }
}

/**
 * Runs `navigate` after giving app-leave listeners a chance to flush.
 * Executes synchronously if no listener registers a `waitUntil` promise.
 */
export function navigateApp(navigate: () => void): void {
  const pending = dispatchAppLeave();
  if (pending.length) {
    Promise.allSettled(pending)
      .then(navigate)
      .catch(() => {});
  } else {
    navigate();
  }
}

/**
 * Reloads the current page after giving listeners a chance to note that the
 * app initiated the reload.
 */
export function reloadApp(): void {
  navigateApp(() => {
    location.reload();
  });
}
