import { I18n } from '@affine/i18n';
import { dialog, type WebContents, webContents } from 'electron';

/**
 * Renderers holding work that exists nowhere else. Electron only raises
 * `beforeunload` for a tab's own navigation, not when its window closes or the
 * app quits, and a refused unload is silent. The main process asks instead.
 */
type Work = {
  /** AI requests. */
  requests?: boolean;
  /** Native comments, replies or edits still held by this renderer. */
  drafts?: boolean;
  /** What each plugin would lose, in words for the user. */
  plugins?: string[];
  /**
   * Plugins hold changes that they save when asked to, or are starting, and
   * the page must note that it did not end because of them.
   */
  flush?: boolean;
  /** The device does not store the last changes of notes. */
  unstored?: boolean;
};
export type UnsavedWork =
  | boolean
  | { plugins: string[]; flush: boolean }
  | { drafts: boolean }
  | { unstored: boolean };
const reported = new WeakMap<WebContents, Work>();
const approved = new WeakSet<WebContents>();
const flushed = new WeakMap<WebContents, number>();

const maxShown = 10;
const flushLimitMs = 3000;
/** Quitting passes several checks. One flush is enough for all of them. */
const flushedForMs = 1000;

/** AI, plugins and notes report independently. None clears another. */
export function setUnsavedWork(contents: WebContents, value: UnsavedWork) {
  if (contents.isDestroyed()) return;
  const work =
    typeof value !== 'object'
      ? { requests: value === true }
      : 'drafts' in value
        ? { drafts: value.drafts === true }
        : 'unstored' in value
          ? { unstored: value.unstored === true }
          : {
              plugins: value.plugins.filter(label => typeof label === 'string'),
              flush: value.flush === true,
            };
  reported.set(contents, { ...reported.get(contents), ...work });
}

const isUnsaved = (contents: WebContents) => {
  const work = reported.get(contents);
  return !!work?.requests || !!work?.unstored || !!work?.plugins?.length;
};

/** A programmatic close cannot discard an uncommitted edit or bypass
 * the ordinary interactive close flow for in-progress work. */
export function hasPendingWork(contents: WebContents) {
  const work = reported.get(contents);
  return isUnsaved(contents) || !!work?.flush || !!work?.drafts;
}

function question(holding: readonly WebContents[]) {
  const works = holding.map(contents => reported.get(contents));
  const plugins = works.flatMap(work => work?.plugins ?? []);
  const others: string[] = [];
  if (works.some(work => work?.unstored)) {
    others.push(
      I18n['com.affine.unstored-notes.title'](),
      I18n['com.affine.unstored-notes.message']()
    );
  }
  const onlyRequests = !plugins.length && !others.length;
  if (works.some(work => work?.requests)) {
    others.push(I18n['com.affine.ai.unsaved-requests.message']());
  }
  if (!plugins.length) {
    return {
      message: onlyRequests
        ? I18n['com.affine.ai.unsaved-requests.title']()
        : I18n['com.affine.plugins.unsaved.title'](),
      detail: others.join('\n\n'),
    };
  }
  const list = plugins.slice(0, maxShown).map(label => `• ${label}`);
  if (plugins.length > maxShown) list.push('…');
  return {
    message: I18n['com.affine.plugins.unsaved.title'](),
    detail: [
      I18n['com.affine.plugins.unsaved.message'](),
      list.join('\n'),
      ...others,
    ].join('\n\n'),
  };
}

/**
 * Returns whether these renderers may be discarded, asking the user if any of
 * them holds unsaved work. Agreeing covers the unload that follows.
 */
export function confirmDiscardUnsavedWork(
  targets: readonly WebContents[] = webContents.getAllWebContents()
) {
  const holding = targets.filter(
    contents => !contents.isDestroyed() && isUnsaved(contents)
  );
  if (!holding.length) return true;
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    ...question(holding),
    buttons: [
      I18n['com.affine.ai.unsaved-requests.keep'](),
      I18n['com.affine.ai.unsaved-requests.discard'](),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (choice !== 1) return false;
  for (const contents of holding) approve(contents);
  return true;
}

function approve(contents: WebContents) {
  // The page can still have changes to flush.
  const work = reported.get(contents);
  reported.set(contents, { flush: work?.flush, drafts: work?.drafts });
  approved.add(contents);
}

/**
 * Closing a window or view raises no event in the page. Let plugins there save
 * what they have not written yet, and the host note that this is no crash.
 * Undefined if there is nothing to wait for, so callers can go on at once, for
 * example while the system shuts down.
 */
export function flushPluginWork(
  targets: readonly WebContents[] = webContents.getAllWebContents()
): Promise<void> | undefined {
  const writing = targets.filter(
    contents =>
      !contents.isDestroyed() &&
      reported.get(contents)?.flush &&
      Date.now() - (flushed.get(contents) ?? 0) > flushedForMs
  );
  if (!writing.length) return undefined;
  const flush = Promise.allSettled(
    writing.map(contents =>
      contents.executeJavaScript('globalThis.__flushPluginWriters?.()')
    )
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise(resolve => {
    timer = setTimeout(resolve, flushLimitMs);
  });
  return Promise.race([flush, limit]).then(() => {
    clearTimeout(timer);
    for (const contents of writing) flushed.set(contents, Date.now());
  });
}

export function guardUnsavedWork(contents: WebContents) {
  // The page and everything it held in memory are gone.
  const forget = () => {
    reported.delete(contents);
    approved.delete(contents);
  };
  contents.on('did-navigate', forget);
  contents.on('render-process-gone', forget);
  contents.on('will-prevent-unload', event => {
    if (
      approved.has(contents) ||
      (isUnsaved(contents) && confirmDiscardUnsavedWork([contents]))
    )
      event.preventDefault();
  });
}
