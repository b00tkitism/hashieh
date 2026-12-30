import { EventEmitter } from 'node:events';

import { getOrCreateI18n } from '@affine/i18n';
import type { WebContents } from 'electron';
import { beforeEach, expect, test, vi } from 'vitest';

const { all, showMessageBoxSync } = vi.hoisted(() => ({
  all: [] as unknown[],
  showMessageBoxSync: vi.fn(),
}));
vi.mock('electron', () => ({
  dialog: { showMessageBoxSync },
  webContents: { getAllWebContents: () => all },
}));

const {
  confirmDiscardUnsavedWork,
  flushPluginWork,
  guardUnsavedWork,
  hasPendingWork,
  setUnsavedWork,
} = await import('../../src/main/windows-manager/unsaved-work');

getOrCreateI18n();
const KEEP = 0;
const DISCARD = 1;

function renderer(destroyed = false) {
  const executeJavaScript = vi.fn(async (_code: string) => {});
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
    executeJavaScript,
  }) as unknown as WebContents;
  guardUnsavedWork(contents);
  all.push(contents);
  const unload = () => {
    const event = { preventDefault: vi.fn() };
    (contents as unknown as EventEmitter).emit('will-prevent-unload', event);
    // Preventing this event lets the page unload.
    return event.preventDefault.mock.calls.length > 0;
  };
  return { contents, executeJavaScript, unload };
}

beforeEach(() => {
  all.length = 0;
  showMessageBoxSync.mockReset().mockReturnValue(KEEP);
});

test('extension close stays blocked by unfinished writers, requests, local edits or unstored notes', () => {
  const { contents } = renderer();
  expect(hasPendingWork(contents)).toBe(false);
  for (const work of [
    true,
    { plugins: [], flush: true },
    { plugins: ['Draft'], flush: false },
    { unstored: true },
    { drafts: true },
  ]) {
    setUnsavedWork(contents, work);
    expect(hasPendingWork(contents)).toBe(true);
    setUnsavedWork(contents, false);
    setUnsavedWork(contents, { plugins: [], flush: false });
    setUnsavedWork(contents, { unstored: false });
    if (typeof work === 'object' && 'drafts' in work)
      expect(hasPendingWork(contents)).toBe(true);
    setUnsavedWork(contents, { drafts: false });
    expect(hasPendingWork(contents)).toBe(false);
  }
  expect(showMessageBoxSync).not.toHaveBeenCalled();
});

test('nothing is asked while every request is saved', () => {
  const { contents } = renderer();
  expect(confirmDiscardUnsavedWork()).toBe(true);
  setUnsavedWork(contents, true);
  setUnsavedWork(contents, false);
  expect(confirmDiscardUnsavedWork()).toBe(true);
  expect(showMessageBoxSync).not.toHaveBeenCalled();
});

test('keeping is the default and leaves the work protected', () => {
  const { contents, unload } = renderer();
  setUnsavedWork(contents, true);
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(showMessageBoxSync).toHaveBeenCalledWith(
    expect.objectContaining({ defaultId: KEEP, cancelId: KEEP })
  );
  expect(unload()).toBe(false);
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(showMessageBoxSync).toHaveBeenCalledTimes(3);
});

test('agreeing once covers the unload and quit that follow', () => {
  const { contents, unload } = renderer();
  setUnsavedWork(contents, true);
  showMessageBoxSync.mockReturnValue(DISCARD);
  expect(confirmDiscardUnsavedWork([contents])).toBe(true);
  expect(unload()).toBe(true);
  expect(confirmDiscardUnsavedWork()).toBe(true);
  expect(showMessageBoxSync).toHaveBeenCalledOnce();
});

test('approval ends with the page it was given for', () => {
  const { contents, unload } = renderer();
  setUnsavedWork(contents, true);
  showMessageBoxSync.mockReturnValue(DISCARD);
  expect(unload()).toBe(true);
  (contents as unknown as EventEmitter).emit('did-navigate');
  setUnsavedWork(contents, true);
  showMessageBoxSync.mockReturnValue(KEEP);
  expect(unload()).toBe(false);
  expect(showMessageBoxSync).toHaveBeenCalledTimes(2);
});

test('only the tab being closed is considered', () => {
  const first = renderer();
  const second = renderer();
  setUnsavedWork(second.contents, true);
  expect(confirmDiscardUnsavedWork([first.contents])).toBe(true);
  expect(showMessageBoxSync).not.toHaveBeenCalled();
  expect(confirmDiscardUnsavedWork()).toBe(false);
});

test('a crashed or destroyed renderer does not hold up quitting', () => {
  const crashed = renderer();
  setUnsavedWork(crashed.contents, true);
  (crashed.contents as unknown as EventEmitter).emit('render-process-gone');
  setUnsavedWork(renderer(true).contents, true);
  expect(confirmDiscardUnsavedWork()).toBe(true);
  expect(showMessageBoxSync).not.toHaveBeenCalled();
});

test('an unload blocked for another reason keeps its existing behavior', () => {
  const { unload } = renderer();
  expect(unload()).toBe(false);
  expect(showMessageBoxSync).not.toHaveBeenCalled();
});

test('plugins and AI requests hold a page independently', () => {
  const { contents, unload } = renderer();
  const holds = (...plugins: string[]) =>
    setUnsavedWork(contents, { plugins, flush: false });
  setUnsavedWork(contents, true);
  holds('Whiteboards: Plan', 'Cards: Draft');
  expect(confirmDiscardUnsavedWork()).toBe(false);
  const [{ message, detail }] = showMessageBoxSync.mock.calls[0];
  expect(message).toBe('Discard unsaved work?');
  expect(detail).toContain('Whiteboards: Plan');
  expect(detail).toContain('Cards: Draft');
  expect(detail).toContain('AI');
  // One holder finishes. The others still count.
  setUnsavedWork(contents, false);
  holds('Cards: Draft');
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(showMessageBoxSync.mock.calls[1][0].detail).not.toContain('AI');
  expect(unload()).toBe(false);
  holds();
  expect(confirmDiscardUnsavedWork()).toBe(true);
  setUnsavedWork(contents, true);
  holds();
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(showMessageBoxSync).toHaveBeenCalledTimes(4);
});

test('changes that the device does not store are asked about, also with others', () => {
  const { contents, unload } = renderer();
  const plugins = { plugins: ['Cards: Draft'], flush: false };
  setUnsavedWork(contents, { unstored: true });
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(unload()).toBe(false);
  const asked = () => showMessageBoxSync.mock.lastCall![0];
  expect(asked().message).toBe('Discard unsaved work?');
  expect(asked().detail).toContain('Your last changes are not saved');
  expect(asked().detail).not.toContain('AI');
  setUnsavedWork(contents, plugins);
  setUnsavedWork(contents, true);
  confirmDiscardUnsavedWork();
  expect(asked().detail).toContain('Your last changes are not saved');
  expect(asked().detail).toContain('Cards: Draft');
  expect(asked().detail).toContain('AI');
  // The device stores again. The others still count.
  setUnsavedWork(contents, { unstored: false });
  expect(confirmDiscardUnsavedWork()).toBe(false);
  expect(asked().detail).not.toContain('Your last changes');
  setUnsavedWork(contents, { ...plugins, plugins: [] });
  setUnsavedWork(contents, false);
  showMessageBoxSync.mockClear();
  expect(confirmDiscardUnsavedWork()).toBe(true);
  expect(showMessageBoxSync).not.toHaveBeenCalled();
});

test('a long list of holders is shortened', () => {
  const { contents } = renderer();
  const plugins = Array.from({ length: 30 }, (_, index) => `Plugin ${index}`);
  setUnsavedWork(contents, { plugins, flush: false });
  confirmDiscardUnsavedWork();
  const { detail } = showMessageBoxSync.mock.calls[0][0];
  expect(detail).toContain('Plugin 9');
  expect(detail).not.toContain('Plugin 10');
});

test('only pages with open writers are flushed, once per closing', async () => {
  const idle = renderer();
  const writing = renderer();
  setUnsavedWork(idle.contents, { plugins: [], flush: false });
  expect(flushPluginWork()).toBeUndefined();
  setUnsavedWork(writing.contents, { plugins: [], flush: true });
  await flushPluginWork();
  expect(idle.executeJavaScript).not.toHaveBeenCalled();
  expect(writing.executeJavaScript).toHaveBeenCalledOnce();
  // Quitting follows the closed window at once and must not wait again.
  expect(flushPluginWork()).toBeUndefined();
});

test('agreeing to lose work still lets other changes be flushed', () => {
  const { contents } = renderer();
  setUnsavedWork(contents, { plugins: ['Cards: Draft'], flush: true });
  showMessageBoxSync.mockReturnValue(DISCARD);
  expect(confirmDiscardUnsavedWork()).toBe(true);
  expect(flushPluginWork()).toBeInstanceOf(Promise);
});

test('a page that does not answer delays closing for a limited time', async () => {
  vi.useFakeTimers();
  try {
    const stuck = renderer();
    stuck.executeJavaScript.mockReturnValue(new Promise(() => {}));
    const failing = renderer();
    failing.executeJavaScript.mockRejectedValue(new Error('gone'));
    for (const { contents } of [stuck, failing]) {
      setUnsavedWork(contents, { plugins: [], flush: true });
    }
    const flushed = flushPluginWork();
    await vi.advanceTimersByTimeAsync(3000);
    await flushed;
  } finally {
    vi.useRealTimers();
  }
});
