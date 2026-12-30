import { beforeEach, expect, test, vi } from 'vitest';

import { showTabContextMenu } from '../../src/main/windows-manager/context-menu';

type Choice = { label?: string; click?: () => void };
const state = vi.hoisted(() => {
  const view = { id: 'pane', path: { pathname: '/all' } };
  const tab = { id: 'tab', views: [view], basename: '/workspace/w' };
  const active = { basename: tab.basename };
  const unsubscribe = vi.fn();
  const native = {
    tabViewsMeta: { workbenches: [tab] },
    activeWorkbenchMeta: active,
    tabAction$: { subscribe: () => ({ unsubscribe }) },
  };
  return {
    active,
    native,
    unsubscribe,
    foreground: true,
    tab,
    view,
    items: [] as Choice[],
    close: () => {},
  };
});
vi.mock('../../src/main/windows-manager/tab-views', () => ({
  WebContentViewsManager: { instance: state.native },
}));
vi.mock('../../src/main/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('electron', () => ({
  Menu: {
    buildFromTemplate(items: Choice[]) {
      state.items = items;
      return {
        popup() {},
        on(_name: string, close: () => void) {
          state.close = close;
        },
      };
    },
  },
}));
beforeEach(() => {
  state.foreground = true;
  state.tab.basename = state.active.basename = '/workspace/w';
  state.view.path.pathname = '/all';
  state.items = [];
  state.unsubscribe.mockClear();
});
const title = 'org.test · بررسی & open';
function popup(labels = [title], paneId = 'pane') {
  return showTabContextMenu(
    'tab',
    0,
    { paneId, labels },
    () => state.foreground
  );
}
async function dismiss() {
  state.close();
  await new Promise(resolve => setTimeout(resolve, 10));
  expect(state.unsubscribe).toHaveBeenCalledOnce();
  state.unsubscribe.mockClear();
}
test('only an index is returned to the foreground and duplicate labels keep their positions', async () => {
  const menu = popup([title, title]);
  expect(state.items.at(-1)?.label).toBe('org.test · بررسی && open');
  state.items.at(-1)?.click?.();
  state.items.at(-2)?.click?.();
  await dismiss();
  expect(await menu).toEqual({ type: 'extension-choice', index: 1 });
});
test('withheld or stale native choices return no action', async () => {
  for (const change of [
    () => {
      state.view.path.pathname = '/trash';
    },
    () => {
      state.foreground = false;
    },
    () => {
      state.active.basename = '/workspace/other';
    },
  ]) {
    const menu = popup();
    change();
    state.items.at(-1)?.click?.();
    await dismiss();
    expect(await menu).toBeNull();
    state.foreground = true;
    state.view.path.pathname = '/all';
    state.active.basename = state.tab.basename;
  }
});
test('no extension option for missing credentials, mismatched views, or invalid text', async () => {
  for (const [labels, paneId] of [
    [[title], 'other'],
    [['unauthorized\nlabel'], 'pane'],
    [['unsafe\u202e'], 'pane'],
    [[title.repeat(40)], 'pane'],
    [Array.from({ length: 65 }, () => title), 'pane'],
  ] as const) {
    const menu = popup([...labels], paneId);
    expect(state.items.at(-1)?.label).toBe('Open in split view');
    await dismiss();
    expect(await menu).toBeNull();
  }
  state.foreground = false;
  const background = popup();
  expect(state.items.at(-1)?.label).toBe('Open in split view');
  await dismiss();
  expect(await background).toBeNull();
  state.foreground = true;
  state.active.basename = '/workspace/other';
  const foreign = popup();
  expect(state.items.at(-1)?.label).toBe('Open in split view');
  await dismiss();
  expect(await foreign).toBeNull();
});
test('dismissing a native menu and a missing tab both return null', async () => {
  const menu = popup();
  await dismiss();
  expect(await menu).toBeNull();
  expect(await showTabContextMenu('gone', 0)).toBeNull();
});
