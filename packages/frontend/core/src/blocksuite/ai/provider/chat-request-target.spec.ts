import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';

import {
  type AIChatTargetScope,
  bindChatRequestScope,
  captureChatRequestTargets,
} from './chat-request-target';

const cleanups: (() => void)[] = [];

function createScope() {
  const controller = new AbortController();
  const dispose = vi.fn(() => controller.abort());
  return {
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    dispose,
    controller,
  };
}

function bind(host: EditorHost, capture: () => AIChatTargetScope) {
  const dispose = bindChatRequestScope(() => host, capture);
  cleanups.push(dispose);
  return dispose;
}

function capture(host: EditorHost) {
  const scope = captureChatRequestTargets(host);
  cleanups.push(scope.dispose);
  return scope;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

test('a newly mounted target invalidates a request that began without a destination', () => {
  const host = {} as EditorHost;
  const pending = capture(host);
  const late = vi.fn(createScope);
  expect(pending.isCurrent()).toBe(true);
  bind(host, late);
  expect(pending.signal.aborted).toBe(true);
  expect(pending.isCurrent()).toBe(false);
  expect(late).not.toHaveBeenCalled();
});

test('replacing a target cannot retag an existing request for the same editor', () => {
  const host = {} as EditorHost;
  const original = createScope();
  const unbind = bind(host, () => original);
  const pending = capture(host);
  unbind();
  bind(host, createScope);
  expect(pending.signal.aborted).toBe(true);
  expect(original.dispose).toHaveBeenCalledOnce();
});

test('unrelated target mounts and unmounts preserve a pending request', () => {
  const host = {} as EditorHost;
  const original = createScope();
  bind(host, () => original);
  const pending = capture(host);
  const other = vi.fn(createScope);
  bind({} as EditorHost, other)();
  expect(pending.isCurrent()).toBe(true);
  expect(pending.signal.aborted).toBe(false);
  expect(original.dispose).not.toHaveBeenCalled();
  expect(other).not.toHaveBeenCalled();
});

test('a target rebound to the requested editor is rejected even before its next render', () => {
  const host = {} as EditorHost;
  let current = {} as EditorHost;
  const late = vi.fn(createScope);
  cleanups.push(bindChatRequestScope(() => current, late));
  const pending = capture(host);
  current = host;
  expect(pending.isCurrent()).toBe(false);
  expect(late).not.toHaveBeenCalled();
});

test('cancellation by one target releases all captured targets immediately', () => {
  const host = {} as EditorHost;
  const first = createScope();
  const second = createScope();
  bind(host, () => first);
  bind(host, () => second);
  const pending = capture(host);
  first.controller.abort();
  expect(pending.signal.aborted).toBe(true);
  expect(first.dispose).toHaveBeenCalledOnce();
  expect(second.dispose).toHaveBeenCalledOnce();
  pending.dispose();
  expect(second.dispose).toHaveBeenCalledOnce();
});

test('reentrant target registration during capture cannot establish a replacement destination', () => {
  const host = {} as EditorHost;
  const original = createScope();
  const replacement = vi.fn(createScope);
  bind(host, () => {
    bind(host, replacement);
    return original;
  });
  const pending = capture(host);
  expect(pending.isCurrent()).toBe(false);
  expect(pending.signal.aborted).toBe(true);
  expect(original.dispose).toHaveBeenCalledOnce();
  expect(replacement).not.toHaveBeenCalled();
});

test('capture failure releases earlier scopes without retaining destination monitors', () => {
  const host = {} as EditorHost;
  const original = createScope();
  const getHost = vi.fn(() => host);
  cleanups.push(bindChatRequestScope(getHost, () => original));
  const failure = new Error('test capture failure');
  bind(host, () => {
    throw failure;
  });
  expect(() => capture(host)).toThrow(failure);
  expect(original.dispose).toHaveBeenCalledOnce();
  getHost.mockClear();
  bind({} as EditorHost, createScope)();
  expect(getHost).not.toHaveBeenCalled();
});

test('explicit release stops checking targets on later registrations', () => {
  const host = {} as EditorHost;
  const getHost = vi.fn(() => host);
  const original = createScope();
  cleanups.push(bindChatRequestScope(getHost, () => original));
  const pending = capture(host);
  pending.dispose();
  pending.dispose();
  getHost.mockClear();
  bind(host, createScope)();
  expect(getHost).not.toHaveBeenCalled();
  expect(original.dispose).toHaveBeenCalledOnce();
});
