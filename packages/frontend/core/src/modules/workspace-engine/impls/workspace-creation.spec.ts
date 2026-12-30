import { BehaviorSubject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { createForAccount, withCreationStores } from './workspace-creation';

const owner = { id: 'alice' };
const other = { id: 'bob' };

function storage() {
  return {
    connect: vi.fn(),
    waitForConnected: vi.fn(async () => {}),
    disconnect: vi.fn(),
  };
}

describe('workspace creation', () => {
  it.each(['first', 'second', 'initialize', 'success'])(
    'disconnects each opened store exactly once on %s',
    async stage => {
      const first = storage();
      const second = storage();
      const initialize = vi.fn(async () => {});
      const failure = new Error('interrupted');
      if (stage === 'first') first.waitForConnected.mockRejectedValue(failure);
      if (stage === 'second')
        second.waitForConnected.mockRejectedValue(failure);
      if (stage === 'initialize') initialize.mockRejectedValue(failure);
      const run = withCreationStores(first, second, initialize);
      if (stage === 'success') await run;
      else await expect(run).rejects.toBe(failure);
      expect(first.disconnect).toHaveBeenCalledTimes(1);
      expect(second.disconnect).toHaveBeenCalledTimes(
        stage === 'first' ? 0 : 1
      );
      expect(initialize).toHaveBeenCalledTimes(
        stage === 'first' || stage === 'second' ? 0 : 1
      );
    }
  );

  it('publishes the new ID only after the owner has a refreshed list', async () => {
    const accounts = new BehaviorSubject(owner);
    const order: string[] = [];
    const id = await createForAccount(
      accounts,
      async () => 'workspace',
      async (workspace, creator, check) => {
        check();
        order.push(workspace, creator);
      },
      async current => {
        order.push('refreshed', current);
      }
    );
    expect(id).toBe('workspace');
    expect(order).toEqual(['workspace', owner.id, 'refreshed', owner.id]);
    expect(accounts.observed).toBe(false);
  });

  it('reconciles an accepted server create after local setup fails', async () => {
    const accounts = new BehaviorSubject(owner);
    const first = storage();
    const second = storage();
    const refresh = vi.fn(async () => {
      expect(first.disconnect).toHaveBeenCalledOnce();
      expect(second.disconnect).toHaveBeenCalledOnce();
    });
    const create = vi.fn(async () => 'workspace');
    const result = createForAccount(
      accounts,
      create,
      () =>
        withCreationStores(first, second, async () => {
          throw new Error('write failed');
        }),
      refresh
    );
    await expect(result).rejects.toThrow('write failed');
    expect(create).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledWith(owner.id);
    expect(accounts.observed).toBe(false);
  });

  it('never initializes or refreshes the new account when the user changes during creation', async () => {
    const accounts = new BehaviorSubject(owner);
    const gate = Promise.withResolvers<string>();
    const initialize = vi.fn(async () => {});
    const refresh = vi.fn(async () => {});
    const result = createForAccount(
      accounts,
      () => gate.promise,
      initialize,
      refresh
    );
    accounts.next(other);
    gate.resolve('workspace');
    await expect(result).rejects.toThrow('account changed');
    expect(initialize).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(accounts.observed).toBe(false);
  });

  it('rejects a transient account handoff and reconciles the committed ID only for the original account', async () => {
    const accounts = new BehaviorSubject(owner);
    const refresh = vi.fn(async () => {});
    const first = storage();
    const second = storage();
    const result = createForAccount(
      accounts,
      async () => 'workspace',
      (_id, _owner, check) =>
        withCreationStores(first, second, async () => {
          accounts.next(other);
          accounts.next(owner);
          check();
        }),
      refresh
    );
    await expect(result).rejects.toThrow('account changed');
    expect(first.disconnect).toHaveBeenCalledOnce();
    expect(second.disconnect).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledWith(owner.id);
    expect(accounts.observed).toBe(false);
  });

  it('keeps the original author for a pending storage write and withholds the ID after switching', async () => {
    const accounts = new BehaviorSubject(owner);
    const authors: string[] = [];
    const refresh = vi.fn(async () => {});
    const result = createForAccount(
      accounts,
      async () => 'workspace',
      async (_id, creator) => {
        await Promise.resolve().then(() => accounts.next(other));
        authors.push(creator);
      },
      refresh
    );
    await expect(result).rejects.toThrow('account changed');
    expect(authors).toEqual([owner.id]);
    expect(refresh).not.toHaveBeenCalled();
    expect(accounts.observed).toBe(false);
  });

  it('needs a signed-in owner and does not announce a rejected mutation', async () => {
    const accounts = new BehaviorSubject<typeof owner | null>(null);
    const create = vi.fn(async () => {
      throw new Error('denied');
    });
    const initialize = vi.fn(async () => {});
    const refresh = vi.fn(async () => {});
    await expect(
      createForAccount(accounts, create, initialize, refresh)
    ).rejects.toThrow('Sign in');
    expect(create).not.toHaveBeenCalled();
    accounts.next(owner);
    await expect(
      createForAccount(accounts, create, initialize, refresh)
    ).rejects.toThrow('denied');
    expect(create).toHaveBeenCalledOnce();
    expect(initialize).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(accounts.observed).toBe(false);
  });
});
