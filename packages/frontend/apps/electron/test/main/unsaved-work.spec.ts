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

const { confirmDiscardUnsavedWork, guardUnsavedWork, setUnsavedWork } =
  await import('../../src/main/windows-manager/unsaved-work');

getOrCreateI18n();
const KEEP = 0;
const DISCARD = 1;

function renderer(destroyed = false) {
  const contents = Object.assign(new EventEmitter(), {
    isDestroyed: () => destroyed,
  }) as unknown as WebContents;
  guardUnsavedWork(contents);
  all.push(contents);
  const unload = () => {
    const event = { preventDefault: vi.fn() };
    (contents as unknown as EventEmitter).emit('will-prevent-unload', event);
    // Preventing this event lets the page unload.
    return event.preventDefault.mock.calls.length > 0;
  };
  return { contents, unload };
}

beforeEach(() => {
  all.length = 0;
  showMessageBoxSync.mockReset().mockReturnValue(KEEP);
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
