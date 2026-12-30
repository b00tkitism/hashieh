import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, test, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  log: vi.fn(),
  loadUrlInActiveTab: vi.fn(),
  addTabWithUrl: vi.fn(),
  openUrlInHiddenWindow: vi.fn(),
  showMainWindow: vi.fn(async () => {}),
  authenticate: vi.fn(),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));
vi.mock('../../src/main/config', () => ({ buildType: 'stable', isDev: false }));
vi.mock('../../src/main/logger', () => ({
  logger: {
    log: mocks.log,
    info: mocks.log,
    warn: mocks.log,
    error: mocks.log,
  },
}));
vi.mock('../../src/main/ui', () => ({
  uiSubjects: { authenticationRequest$: { next: mocks.authenticate } },
}));
vi.mock('../../src/main/windows-manager', () => ({
  addTabWithUrl: mocks.addTabWithUrl,
  loadUrlInActiveTab: mocks.loadUrlInActiveTab,
  openUrlInHiddenWindow: mocks.openUrlInHiddenWindow,
  showMainWindow: mocks.showMainWindow,
}));

import { pluginHandlers } from '@affine-ext/host/desktop';

import { setupDeepLink } from '../../src/main/deep-link';

const plugin = 'org.example.test';
const code = 'not-a-real-code';
const address = (state: string) =>
  `affine://plugin/${plugin}/callback?code=${code}&state=${state}`;
const event = {} as Electron.IpcMainInvokeEvent;

function start() {
  const listeners = new Map<string, (...args: any[]) => void>();
  const app = {
    setAsDefaultProtocolClient: vi.fn(),
    on: (name: string, fn: (...args: any[]) => void) => listeners.set(name, fn),
    whenReady: async () => {},
  };
  setupDeepLink(app as unknown as Electron.App);
  return (name: string, ...args: unknown[]) => listeners.get(name)?.(...args);
}

const opened = () => [
  ...mocks.loadUrlInActiveTab.mock.calls,
  ...mocks.addTabWithUrl.mock.calls,
  ...mocks.openUrlInHiddenWindow.mock.calls,
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe('plugin sign-in callbacks', () => {
  test('reach the tab that waits for them, never a tab URL or a log', async () => {
    const emit = start();
    const answer = pluginHandlers.waitForCallback(event, {
      plugin,
      state: 'running',
    });
    const preventDefault = vi.fn();
    emit('second-instance', { preventDefault }, [
      '/opt/app',
      address('running'),
    ]);
    expect(await answer).toBe(address('running'));
    expect(mocks.showMainWindow).toHaveBeenCalled();
    expect(opened()).toEqual([]);
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(code);
  });

  test('that start the app wait for the plugin', async () => {
    const { argv } = process;
    process.argv = ['/opt/app', address('cold')];
    try {
      start()('ready');
    } finally {
      process.argv = argv;
    }
    await vi.waitFor(() => expect(mocks.showMainWindow).toHaveBeenCalled());
    const signIn = { plugin, state: 'cold' };
    expect(await pluginHandlers.waitForCallback(event, signIn)).toBe(
      address('cold')
    );
    await pluginHandlers.dropCallback(event, signIn);
    const pending = Symbol('pending');
    expect(
      await Promise.race([
        pluginHandlers.waitForCallback(event, signIn),
        new Promise(resolve => setTimeout(resolve, 20, pending)),
      ])
    ).toBe(pending);
    expect(opened()).toEqual([]);
  });

  test('without a state are ignored, and other addresses still work', async () => {
    const emit = start();
    const preventDefault = vi.fn();
    emit('open-url', { preventDefault }, `affine://plugin/${plugin}/callback`);
    emit('open-url', { preventDefault }, 'affine://plugin');
    emit(
      'open-url',
      { preventDefault },
      `affine://authentication?method=oauth&payload=${encodeURIComponent('{"code":"x"}')}`
    );
    emit('open-url', { preventDefault }, 'affine://workspace/one');
    await vi.waitFor(() =>
      expect(mocks.loadUrlInActiveTab.mock.calls).toEqual([
        ['affine://workspace/one'],
      ])
    );
    expect(mocks.authenticate).toHaveBeenCalledTimes(1);
  });
});

test('only an exact active action address reaches its owner, isolated from sign-in, logs and navigation', async () => {
  const emit = start();
  const sender = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
  });
  const source = { sender } as unknown as Electron.IpcMainInvokeEvent;
  const id = crypto.randomUUID();
  const command = 'review.command';
  const action = 'affine://plugin/' + plugin + '/action/' + command;
  const invoke = pluginHandlers.nativeAction;
  expect(
    await invoke(source, {
      type: 'bind',
      kind: 'deepLink',
      id,
      plugin,
      command,
      title: 'Review',
    })
  ).toEqual({ status: 'bound' });
  try {
    const pressed = vi.fn();
    const waiting = invoke(source, { type: 'wait', id }).then(pressed);
    emit('open-url', { preventDefault: vi.fn() }, action + '?state=ignored');
    emit('open-url', { preventDefault: vi.fn() }, action + '#fragment');
    await vi.waitFor(() =>
      expect(mocks.showMainWindow).toHaveBeenCalledTimes(2)
    );
    expect(pressed).not.toHaveBeenCalled();
    emit('open-url', { preventDefault: vi.fn() }, action);
    await waiting;
    expect(pressed).toHaveBeenCalledWith({ status: 'pressed' });
    expect(opened()).toEqual([]);
    expect(mocks.authenticate).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.log.mock.calls)).not.toContain(command);
  } finally {
    await invoke(source, { type: 'release', id });
  }
});
