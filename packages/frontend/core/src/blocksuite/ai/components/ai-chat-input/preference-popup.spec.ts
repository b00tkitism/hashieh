/**
 * @vitest-environment happy-dom
 */
import { signal } from '@preact/signals-core';
import { afterEach, expect, test, vi } from 'vitest';

import { ChatInputPreference } from './preference-popup';

const captured = vi.hoisted(() => ({
  dynamic: undefined as (() => unknown[]) | undefined,
  actions: [] as { name: string; select: () => void }[],
  toggles: [] as { onChange: (value: boolean) => void }[],
}));

vi.mock('@blocksuite/affine/components/context-menu', () => ({
  menu: {
    dynamic: (read: () => unknown[]) => {
      captured.dynamic = read;
      return () => undefined;
    },
    action: (config: { name: string; select: () => void }) => {
      captured.actions.push(config);
      return () => undefined;
    },
    subMenu: () => () => undefined,
    toggleSwitch: (config: { onChange: (value: boolean) => void }) => {
      captured.toggles.push(config);
      return () => undefined;
    },
    group: () => () => undefined,
  },
  popupTargetFromElement: (element: HTMLElement) => element,
  popMenu: (
    _target: unknown,
    { options }: { options: { onClose: () => void } }
  ) => {
    const menu = {
      closed: false,
      close: () => {
        menu.closed = true;
        options.onClose();
      },
    };
    return menu;
  },
}));

vi.unstubAllGlobals();
customElements.define('chat-input-preference-model-test', ChatInputPreference);

async function setup() {
  let generation = 0;
  const service = {
    models: signal<
      { id: string; category: string; version: string; available: boolean }[]
    >([]),
    modelId: signal<string | undefined>(undefined),
    loadState: signal<'idle' | 'loading' | 'ready' | 'error'>('loading'),
    captureScope: () => {
      const captured = generation;
      return () => captured === generation;
    },
    revalidate: vi.fn(),
    resetModel: vi.fn(),
    setModel: vi.fn(),
  };
  const preference = new ChatInputPreference();
  preference.aiModelService =
    service as unknown as ChatInputPreference['aiModelService'];
  preference.toolsConfigService = {
    config: signal({}),
    setConfig: vi.fn(),
  } as unknown as ChatInputPreference['toolsConfigService'];
  preference.onExtendedThinkingChange = vi.fn();
  document.body.append(preference);
  await preference.updateComplete;
  const event = new MouseEvent('click');
  Object.defineProperty(event, 'currentTarget', {
    value: preference.querySelector('button'),
  });
  preference.openPreference(event);
  return {
    preference,
    service,
    invalidate: () => {
      generation++;
      service.loadState.value = 'loading';
      service.models.value = [];
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  captured.dynamic = undefined;
  captured.actions = [];
  captured.toggles = [];
});

test('replacing the model service refreshes the label and closes its old menu', async () => {
  const { preference, service } = await setup();
  service.models.value = [
    { id: 'model-a', category: 'First', version: 'A', available: true },
  ];
  service.modelId.value = 'model-a';
  await preference.updateComplete;
  expect(preference.textContent).toContain('First');
  const close = vi.spyOn(preference['preferenceMenu']!, 'close');
  preference.aiModelService = {
    ...service,
    models: signal([
      { id: 'model-b', category: 'Second', version: 'B', available: true },
    ]),
    modelId: signal('model-b'),
  } as unknown as ChatInputPreference['aiModelService'];
  await preference.updateComplete;
  expect(preference.textContent).toContain('Second');
  expect(close).toHaveBeenCalledOnce();
});

test('model menus can move from loading to retry and available choices without reopening', async () => {
  const { service } = await setup();
  expect(captured.dynamic!()).toHaveLength(1);
  expect(captured.actions).toEqual([]);
  service.loadState.value = 'error';
  captured.dynamic!();
  expect(captured.actions).toHaveLength(1);
  captured.actions[0].select();
  expect(service.revalidate).toHaveBeenCalledOnce();
  captured.actions = [];
  service.loadState.value = 'ready';
  service.models.value = [
    { id: 'model-a', category: 'Model', version: 'A', available: true },
  ];
  captured.dynamic!();
  expect(captured.actions.map(action => action.name)).toEqual([
    'Auto',
    'Model',
  ]);
  captured.actions[1].select();
  expect(service.setModel).toHaveBeenCalledExactlyOnceWith('model-a');
});

test('invalidation closes the menu and revokes captured model and settings actions', async () => {
  const { preference, service, invalidate } = await setup();
  service.loadState.value = 'ready';
  service.models.value = [
    { id: 'model-a', category: 'Model', version: 'A', available: true },
  ];
  captured.dynamic!();
  const menu = preference['preferenceMenu']!;
  const close = vi.spyOn(menu, 'close');
  invalidate();
  expect(close).toHaveBeenCalledOnce();
  for (const action of captured.actions) action.select();
  for (const toggle of captured.toggles) toggle.onChange(true);
  expect(service.setModel).not.toHaveBeenCalled();
  expect(service.resetModel).not.toHaveBeenCalled();
  expect(preference.onExtendedThinkingChange).not.toHaveBeenCalled();
  expect(preference.toolsConfigService.setConfig).not.toHaveBeenCalled();
});
