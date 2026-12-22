/**
 * @vitest-environment happy-dom
 */
import { act, renderHook } from '@testing-library/react';
import { Framework, FrameworkRoot, MemoryMemento } from '@toeverything/infra';
import { type PropsWithChildren, StrictMode } from 'react';
import { BehaviorSubject } from 'rxjs';
import { expect, test } from 'vitest';

import { AIDraftService } from '../services/ai-draft';
import { AIDraftStorage } from '../services/ai-draft-storage';
import { AIPendingStorage } from '../services/ai-pending-storage';
import { useAIDraft } from './use-draft';

function setup() {
  const account = new BehaviorSubject<{ id: string } | null>({
    id: 'account-a',
  });
  const globalState = new MemoryMemento();
  const framework = new Framework();
  framework.service(
    AIDraftStorage,
    () => new AIDraftStorage(`hook-draft-${crypto.randomUUID()}`)
  );
  framework.service(
    AIPendingStorage,
    () => new AIPendingStorage(`hook-pending-${crypto.randomUUID()}`)
  );
  framework.service(
    AIDraftService,
    container =>
      new AIDraftService(
        container.get(AIDraftStorage),
        {
          server: {
            id: 'server-a',
            baseUrl: 'https://hook.example.invalid',
            account$: account,
          },
        } as never,
        { globalState } as never,
        {} as never,
        container.get(AIPendingStorage)
      )
  );
  const provider = framework.provider();
  const manager = provider.get(AIDraftService);
  const storage = provider.get(AIDraftStorage);
  const wrapper = ({ children }: PropsWithChildren) => (
    <StrictMode>
      <FrameworkRoot framework={provider}>{children}</FrameworkRoot>
    </StrictMode>
  );
  return { account, manager, storage, wrapper };
}

test('a batched sign-out and sign-in refreshes the handle even when the account ID is unchanged', () => {
  const { account, manager, storage, wrapper } = setup();
  const { result, unmount } = renderHook(
    () => useAIDraft('workspace-a', 'doc-a'),
    { wrapper }
  );
  try {
    const original = result.current;
    act(() => {
      account.next({ id: 'account-a' });
    });
    expect(result.current).toBe(original);
    act(() => {
      account.next(null);
      account.next({ id: 'account-a' });
    });
    expect(original.isCurrent()).toBe(false);
    expect(result.current).not.toBe(original);
    expect(result.current.isCurrent()).toBe(true);
    expect(account.observers).toHaveLength(1);
  } finally {
    unmount();
    manager.dispose();
    storage.dispose();
  }
  expect(account.observers).toHaveLength(0);
});

test('document and workspace changes receive separate immutable draft handles', () => {
  const { manager, storage, wrapper } = setup();
  const { result, rerender, unmount } = renderHook(
    ({ workspace, doc }) => useAIDraft(workspace, doc),
    {
      wrapper,
      initialProps: { workspace: 'workspace-a', doc: 'doc-a' },
    }
  );
  try {
    const first = result.current;
    rerender({ workspace: 'workspace-a', doc: 'doc-b' });
    const second = result.current;
    expect(second).not.toBe(first);
    rerender({ workspace: 'workspace-b', doc: 'doc-b' });
    expect(result.current).not.toBe(second);
    expect(first.isCurrent()).toBe(true);
    expect(second.isCurrent()).toBe(true);
  } finally {
    unmount();
    manager.dispose();
    storage.dispose();
  }
});
