import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { app, type Session, type WebContents } from 'electron';

import type { PageCrashes } from '../types/preload';

/** Pages that ask after their predecessors look only at the last ones. */
const maxKept = 20;
/** A computer that shuts down ends the page first, and then this process. */
const surviveMs = 2000;

/** Lets the change arrive first, and takes several at once. */
const saveMs = 100;

const pages = new WeakMap<WebContents, string>();
const saving = new Set<Session>();
let isQuitting: boolean | undefined;

const path = () => join(app.getPath('userData'), 'plugin-page-crashes.json');

function read(): PageCrashes {
  try {
    const value: unknown = JSON.parse(readFileSync(path(), 'utf8'));
    return value && typeof value === 'object' ? (value as PageCrashes) : {};
  } catch {
    return {};
  }
}

function record(page: string, how: PageCrashes[string]) {
  const last = Object.entries({ ...read(), [page]: how }).slice(-maxKept);
  try {
    // At once, because the user may end the app now.
    writeFileSync(path(), JSON.stringify(Object.fromEntries(last)));
  } catch (error) {
    console.error('A crash of the page could not be saved', error);
  }
}

/**
 * Chromium keeps changes of the local storage in memory for up to a minute.
 * If the user ends a frozen app, the next start would read what was true long
 * before that.
 */
export function saveStorage({ session }: WebContents) {
  if (!saving.has(session)) {
    saving.add(session);
    setTimeout(() => {
      saving.delete(session);
      session.flushStorageData();
    }, saveMs);
  }
}

/**
 * Note if this page crashes while the app lives on, which only the main
 * process sees. Returns the crashes of earlier pages. If a page is gone and
 * not among them, the whole app ended together with it.
 */
export function watchPageCrashes(contents: WebContents, page: string) {
  if (isQuitting === undefined) {
    isQuitting = false;
    app.once('before-quit', () => {
      isQuitting = true;
    });
  }
  if (!pages.has(contents)) {
    contents.on('render-process-gone', (_, { reason }) => {
      const page = pages.get(contents);
      if (!page || reason === 'clean-exit') {
        return;
      }
      if (reason !== 'killed') {
        record(page, 'crashed');
        return;
      }
      // By the user, or by a system without memory, whoever used it up.
      setTimeout(() => {
        if (!isQuitting) {
          record(page, 'killed');
        }
      }, surviveMs);
    });
  }
  pages.set(contents, page);
  return read();
}
