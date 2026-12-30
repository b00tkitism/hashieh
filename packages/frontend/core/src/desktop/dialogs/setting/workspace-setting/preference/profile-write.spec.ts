import type { WorkspaceServerService } from '@affine/core/modules/cloud';
import type { Workspace } from '@affine/core/modules/workspace';
import { LiveData } from '@toeverything/infra';
import { expect, test, vi } from 'vitest';
import { Doc } from 'yjs';

import { profileWriter } from './profile-write';

function setup(local = false) {
  const root = new Doc();
  const meta = root.getMap('meta');
  meta.set('name', 'Original');
  const owner = new LiveData<boolean | null>(true);
  const permissions = {
    Workspace_Read: true,
    Workspace_Sync: true,
    Workspace_Settings_Read: true,
    Workspace_Settings_Update: true,
  };
  const reply = {
    accountId: 'alice',
    workspaceId: 'test',
    access: { role: 'Owner', permissions },
  };
  const request = vi.fn(async () => reply);
  const server = {
    account$: new LiveData({ id: 'alice' }),
    realtime: { request },
  };
  const servers = {
    server$: new LiveData(server),
    server,
  } as unknown as WorkspaceServerService;
  const state = { ready: true, loaded: true, localError: null };
  const blob = vi.fn(async () => 'uploaded');
  const setName = vi.fn((name: string) => {
    meta.set('name', name);
  });
  const setAvatar = vi.fn((key: string) => {
    meta.set('avatar', key);
  });
  const workspace = {
    rootYDoc: root,
    id: 'test',
    flavour: local ? 'local' : 'affine-cloud',
    openOptions: {},
    engine: { doc: { localState: () => state } },
    setName,
    setAvatar,
    docCollection: { blobSync: { set: blob } },
  } as unknown as Workspace;
  const file = new File(['avatar'], 'test.png', { type: 'image/png' });
  const reduce = vi.fn(async (f: File) => f);
  const writer = profileWriter(workspace, servers, owner, reduce);
  return {
    writer,
    owner,
    meta,
    permissions,
    request,
    reply,
    server,
    state,
    file,
    reduce,
    blob,
    setName,
    setAvatar,
  };
}
test('local edits use the active panel, native cloud edits recheck current owner and settings rights', async () => {
  for (const local of [false, true]) {
    const s = setup(local);
    await s.writer.name('Original', 'تغییر');
    await s.writer.avatar(s.file);
    await s.writer.avatar(null);
    expect(s.setName).toHaveBeenCalledWith('تغییر');
    expect(s.setAvatar.mock.calls).toEqual([['uploaded'], ['']]);
    expect(s.request).toHaveBeenCalledTimes(local ? 0 : 4);
    s.writer.dispose();
    await expect(s.writer.name('تغییر', 'after-close')).rejects.toThrow();
    expect(s.setName).toHaveBeenCalledTimes(1);
  }
});
test('owner transfer, account changes, unavailable documents and panel close interrupt writes', async () => {
  for (const cancel of [
    (s: ReturnType<typeof setup>) => {
      s.owner.setValue(false);
      s.owner.setValue(true);
    },
    (s: ReturnType<typeof setup>) => {
      s.server.account$.setValue({ id: 'bob' });
      s.server.account$.setValue({ id: 'alice' });
    },
    (s: ReturnType<typeof setup>) => {
      s.state.ready = false;
    },
    (s: ReturnType<typeof setup>) => {
      s.writer.dispose();
    },
    (s: ReturnType<typeof setup>) => {
      s.permissions.Workspace_Settings_Update = false;
    },
    (s: ReturnType<typeof setup>) => {
      s.reply.accountId = 'other';
    },
    (s: ReturnType<typeof setup>) => {
      s.reply.workspaceId = 'another';
    },
  ]) {
    const s = setup();
    const writing = s.writer.name('Original', 'pending');
    cancel(s);
    await expect(writing).rejects.toThrow();
    await expect(s.writer.avatar(null)).rejects.toThrow();
    expect(s.setName).not.toHaveBeenCalled();
    expect(s.setAvatar).not.toHaveBeenCalled();
    s.writer.dispose();
  }
});
test('avatar conversion and storage recheck after each await', async () => {
  const s = setup();
  s.reduce.mockImplementationOnce(async file => {
    s.owner.setValue(false);
    return file;
  });
  await expect(s.writer.avatar(s.file)).rejects.toThrow();
  expect(s.blob).not.toHaveBeenCalled();
  s.writer.dispose();
  for (const cancel of ['unmount', 'permission', 'changed']) {
    const t = setup();
    t.blob.mockImplementationOnce(async () => {
      if (cancel === 'unmount') t.writer.dispose();
      if (cancel === 'permission')
        t.permissions.Workspace_Settings_Read = false;
      if (cancel === 'changed') t.meta.set('avatar', 'other');
      return 'new';
    });
    await expect(t.writer.avatar(t.file)).rejects.toThrow();
    expect(t.setAvatar).not.toHaveBeenCalled();
    t.writer.dispose();
  }
});
test('a concurrent rename blocks stale name writes but unrelated avatar changes do not', async () => {
  const s = setup();
  const stale = s.writer.name('Original', 'first');
  s.meta.set('name', 'elsewhere');
  await expect(stale).rejects.toThrow();
  await expect(s.writer.name('Original', 'second')).rejects.toThrow();
  const pending = s.writer.name('elsewhere', 'third');
  s.meta.set('avatar', 'different');
  await pending;
  expect(s.setName.mock.calls).toEqual([['third']]);
  s.writer.dispose();
});
