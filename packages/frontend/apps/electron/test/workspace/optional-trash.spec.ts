import { expect, test, vi } from 'vitest';

// Keep the established storage operations available when a desktop build
// does not yet include the native transaction for reviewed deletion.
test('an older storage pool can still read notes and offers no unconditional fallback', async () => {
  const read = vi.fn();
  const remove = vi.fn();
  vi.doMock('@affine/native', () => ({
    DocStoragePool: function LegacyPool() {
      return new Proxy(
        {},
        {
          get(_target, name) {
            if (name === 'deleteLocalTrash') return undefined;
            if (name === 'getDoc') return read;
            if (name === 'deleteDoc') return remove;
            return vi.fn();
          },
        }
      );
    },
  }));
  vi.doMock('@affine/electron/helper/workspace/meta', () => ({
    getSpaceDBPath: vi.fn(),
  }));
  try {
    const { nbstoreHandlers } =
      await import('@affine/electron/helper/nbstore/handlers');
    expect(nbstoreHandlers.deleteLocalTrash).toBeUndefined();
    await nbstoreHandlers.getDoc('local', 'note');
    expect(read).toHaveBeenCalledWith('local', 'note');
    expect(remove).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock('@affine/native');
    vi.doUnmock('@affine/electron/helper/workspace/meta');
  }
});
