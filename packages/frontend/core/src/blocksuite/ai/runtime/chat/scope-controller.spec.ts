import type { ReactiveController, ReactiveControllerHost } from 'lit';
import { afterEach, expect, test, vi } from 'vitest';

import { AIAppEvents } from '../../provider/ai-app-events';
import { setAIRequestService } from '../request/provider';
import type { AIRequestService } from '../request/service';
import { AIChatScopeController } from './scope-controller';

const activeControllers = new Set<AIChatScopeController>();

function setup() {
  const provider = {
    createScopedService: vi.fn(() => ({ cancelActiveEditorWork: vi.fn() })),
  } as unknown as AIRequestService;
  setAIRequestService(provider, 'workspace-1');
  let identity: unknown[] = ['doc-1'];
  const change = vi.fn();
  const controllers: ReactiveController[] = [];
  const host: ReactiveControllerHost = {
    addController: controller => {
      controllers.push(controller);
    },
    removeController: controller => {
      const index = controllers.indexOf(controller);
      if (index >= 0) controllers.splice(index, 1);
    },
    requestUpdate: vi.fn(),
    updateComplete: Promise.resolve(true),
  };
  const scope = new AIChatScopeController(host, () => identity, change);
  activeControllers.add(scope);
  scope.hostConnected();
  return {
    provider,
    scope,
    change,
    controllers,
    setIdentity: (next: unknown[]) => {
      identity = next;
    },
  };
}

afterEach(() => {
  for (const controller of activeControllers) controller.hostDisconnected();
  activeControllers.clear();
  setAIRequestService(null);
  AIAppEvents.userInfo.next(null);
});

test.each([
  'account',
  'provider',
  'workspace',
  'identity',
  'disconnect',
] as const)(
  '%s replacement invalidates the captured signal and predicate',
  reason => {
    const { provider, scope, setIdentity } = setup();
    const previous = scope.capture()!;
    expect(previous.isCurrent()).toBe(true);
    if (reason === 'account')
      AIAppEvents.userInfo.next({
        id: 'new-user',
        name: 'New user',
        email: 'new@example.invalid',
        avatarUrl: null,
      });
    else if (reason === 'provider') setAIRequestService(null);
    else if (reason === 'workspace')
      setAIRequestService(provider, 'workspace-2');
    else if (reason === 'identity') setIdentity(['doc-2']);
    else scope.hostDisconnected();
    expect(previous.isCurrent()).toBe(false);
    expect(previous.signal.aborted).toBe(true);
    scope.hostDisconnected();
  }
);

test('reentrant cancellation publishes only the newest owner', () => {
  const { scope, change, setIdentity } = setup();
  scope.capture()!.signal.addEventListener(
    'abort',
    () => {
      setIdentity(['newest-doc']);
      scope.refresh();
    },
    { once: true }
  );
  change.mockClear();
  setIdentity(['obsolete-doc']);
  scope.refresh();
  expect(change).toHaveBeenCalledExactlyOnceWith(scope.capture());
  scope.hostDisconnected();
});

test('repeated attachment and unchanged scope leave no extra observers', () => {
  const baseline = AIAppEvents.userInfo.observers.length;
  const { provider, scope, change } = setup();
  scope.hostConnected();
  scope.hostUpdate();
  expect(AIAppEvents.userInfo.observers).toHaveLength(baseline + 1);
  expect(provider.createScopedService).toHaveBeenCalledOnce();
  for (let cycle = 0; cycle < 20; cycle++) {
    scope.hostDisconnected();
    expect(AIAppEvents.userInfo.observers).toHaveLength(baseline);
    scope.hostConnected();
    expect(AIAppEvents.userInfo.observers).toHaveLength(baseline + 1);
  }
  scope.hostDisconnected();
  change.mockClear();
  setAIRequestService(null);
  expect(change).not.toHaveBeenCalled();
});
