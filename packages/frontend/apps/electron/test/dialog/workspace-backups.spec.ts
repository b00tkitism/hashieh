import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DocStoragePool,
  parseWorkspaceRootDocMeta,
  SqliteConnection,
} from '@affine/native';
import fs from 'fs-extra';
import { afterAll, afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Doc, encodeStateAsUpdate } from 'yjs';

const root = fs.mkdtempSync(path.join(tmpdir(), 'affine-synthetic-workspace-'));
const profile = path.join(root, 'profile');
const exported = path.join(root, 'پرونده.affine');
let save = exported,
  load = exported;
const id = 'source';
const name = 'محلی';
const labels = { title: 'Review', message: 'Request', button: 'Select' };
const fileRequest = { kind: 'import', ...labels } as const;
const saveRequest = { kind: 'export', id, name, ...labels } as const;
const blob = Uint8Array.of(7, 8, 255, 1);
const stale = { status: 'stale' };
const unsupported = { status: 'unsupported-file' };
const invalid = { status: 'invalid-workspace' };

vi.doMock('@affine/electron/helper/main-rpc', () => ({
  mainRPC: {
    getPath: async () => profile,
    showOpenDialog: async () => ({ canceled: !load, filePaths: [load] }),
    showSaveDialog: async () => ({ canceled: !save, filePath: save }),
  },
}));
const { getSpaceDBPath, getWorkspaceDBPath } =
  await import('@affine/electron/helper/workspace/meta');
const {
  selectWorkspaceBackup: select,
  commitWorkspaceBackup: commit,
  discardWorkspaceBackup: discard,
  workspaceArchivePage: list,
} = await import('@affine/electron/helper/dialog/workspace-backups');
const { saveDatabase, restoreDatabase } =
  await import('@affine/electron/helper/dialog/backup-database');
const source = () => getSpaceDBPath('local', 'workspace', id);
const archive = path.join(profile, 'deleted-workspaces', id, 'storage.db');

beforeEach(async () => {
  load = save = exported;
  await fs.ensureDir(profile);
});
afterEach(async () => {
  await fs.emptyDir(root);
});
afterAll(async () => {
  vi.doUnmock('@affine/electron/helper/main-rpc');
  await fs.remove(root);
});

function document() {
  const doc = new Doc();
  const meta = doc.getMap('meta');
  meta.set('name', name);
  meta.set('pages', [{ id: 'p1' }]);
  return encodeStateAsUpdate(doc);
}

async function database(
  file: string,
  run?: () => Promise<void>,
  mode: 'valid' | 'missing' | 'corrupt' = 'valid'
) {
  await fs.ensureDir(path.dirname(file));
  const pool = new DocStoragePool();
  try {
    await pool.connect(id, file);
    await pool.setSpaceId(id, id);
    if (mode !== 'missing')
      await pool.pushUpdate(
        id,
        id,
        mode === 'valid' ? document() : Uint8Array.of(1, 2, 3)
      );
    const page = new Doc();
    page.getText('content').insert(0, 'page content');
    await pool.pushUpdate(id, 'p1', encodeStateAsUpdate(page));
    await pool.setBlob(id, { key: 'asset', mime: 'image/png', data: blob });
    await run?.();
  } finally {
    await pool.disconnect(id);
  }
  // Closing a pool can resolve before the last SQLite worker has removed its
  // WAL and shared memory files. Only wait when preparing a closed fixture.
  await expect
    .poll(
      async () =>
        (await fs.readdir(path.dirname(file))).filter(entry =>
          ['-wal', '-shm'].some(
            suffix => entry === path.basename(file) + suffix
          )
        ),
      { timeout: 5000 }
    )
    .toEqual([]);
}

async function verify(file: string, workspace: string) {
  const pool = new DocStoragePool();
  const read = async (key: string) => {
    const { snapshot, updates } = await pool.readDocRecordsReadonly(file, key);
    return [
      ...(snapshot ? [snapshot.bin] : []),
      ...updates.map(item => item.bin),
    ];
  };
  expect(parseWorkspaceRootDocMeta(await read(workspace))).toMatchObject({
    name,
    pageCount: 1,
  });
  if (workspace !== id) expect(await read(id)).toHaveLength(0);
  expect(await read('p1')).toHaveLength(1);
  expect((await pool.readBlobReadonly(file, 'asset'))?.data).toEqual(blob);
}

async function ticket(request: Parameters<typeof select>[0]) {
  const selected = await select(request);
  expect(selected.status).toBe('selected');
  if (selected.status !== 'selected') throw new Error('No selection');
  expect(JSON.stringify(selected)).not.toContain(root);
  return selected.token;
}

async function restore(request: Parameters<typeof select>[0]) {
  const token = await ticket(request);
  const result = await commit(token);
  expect(result.status).toBe('imported');
  if (result.status !== 'imported') throw new Error('Not restored');
  expect(result.workspaceId).not.toBe(id);
  expect(await commit(token)).toEqual(stale);
  return result.workspaceId;
}

test('live snapshots include pending updates and blobs, imports remap roots and leave the selected file alone', async () => {
  const original = await source();
  await database(original, async () => {
    const token = await ticket(saveRequest);
    expect(await fs.pathExists(exported)).toBe(false);
    expect(await commit(token)).toEqual({ status: 'saved' });
    expect(await commit(token)).toEqual(stale);
  });
  const contents = await fs.readFile(exported);
  const made = await restore(fileRequest);
  expect(await fs.readFile(exported)).toEqual(contents);
  await verify(await getSpaceDBPath('local', 'workspace', made), made);
  await verify(original, id);
  await verify(exported, id);
});

test('a WAL-format file can be imported without side effects on the source', async () => {
  await database(exported);
  const before = (await fs.readdir(root)).sort();
  const contents = await fs.readFile(exported);
  expect(before).not.toContain(path.basename(exported) + '-wal');
  expect(before).not.toContain(path.basename(exported) + '-shm');
  const made = await restore(fileRequest);
  expect((await fs.readdir(root)).sort()).toEqual(before);
  expect(await fs.readFile(exported)).toEqual(contents);
  await verify(await getSpaceDBPath('local', 'workspace', made), made);
});

test('recovery requires the same archive the user selected and keeps it intact', async () => {
  await database(archive);
  const before = await fs.readFile(archive);
  const [row] = (await list(0)).items;
  expect(row).toMatchObject({ id, name });
  if (!row) throw new Error('No archived workspace');
  expect(JSON.stringify(row)).not.toContain(root);
  const chosen = { kind: 'recover', archive: row } as const;
  expect(await select({ ...chosen, archive: { ...row, size: 0 } })).toEqual(
    stale
  );
  const first = await restore(chosen);
  const second = await restore(chosen);
  expect(second).not.toBe(first);
  expect(await fs.readFile(archive)).toEqual(before);
  await verify(await getSpaceDBPath('local', 'workspace', first), first);
  await verify(await getSpaceDBPath('local', 'workspace', second), second);
  await fs.unlink(archive);
  expect(await select(chosen)).toEqual({ status: 'missing-archive' });
});

test('private app directories, wrong file types and cancelled dialogs cannot supply a ticket', async () => {
  save = path.join(profile, 'untouched.affine');
  expect(await select(saveRequest)).toEqual(unsupported);
  load = path.join(root, 'unsupported.txt');
  expect(await select(fileRequest)).toEqual(unsupported);
  load = save = '';
  expect(await select(saveRequest)).toEqual({ status: 'cancelled' });
  expect(await select(fileRequest)).toEqual({ status: 'cancelled' });
  const untouched = path.join(root, 'untouched.affine');
  save = untouched;
  const token = await ticket(saveRequest);
  await discard(token);
  expect(await commit(token)).toEqual(stale);
  expect(await fs.pathExists(untouched)).toBe(false);
});

test.each(['-wal', '-shm', '-journal'])(
  'a pre-existing or newly created %s always protects the previous destination',
  async suffix => {
    const sidecar = exported + suffix;
    await fs.writeFile(exported, 'original');
    const token = await ticket(saveRequest);
    await fs.writeFile(sidecar, 'existing');
    expect(await select(saveRequest)).toEqual(unsupported);
    expect(await commit(token)).toEqual(stale);
    expect(await fs.readFile(exported, 'utf8')).toBe('original');
    expect(await fs.readFile(sidecar, 'utf8')).toBe('existing');
  }
);

test('file replacement after review or a final stale check cannot publish a copy', async () => {
  await database(await source());
  await fs.writeFile(exported, 'original');
  const token = await ticket(saveRequest);
  await fs.writeFile(exported, 'new replacement');
  expect(await commit(token)).toEqual(stale);
  expect(await saveDatabase(id, exported, async () => false)).toEqual(stale);
  expect(await fs.readFile(exported, 'utf8')).toBe('new replacement');
  expect(await fs.readdir(root)).not.toContainEqual(
    expect.stringMatching(/^\.workspace-save-/)
  );
  let count = 0;
  expect(
    await restoreDatabase(await source(), async () => ++count < 2)
  ).toEqual(stale);
  expect(count).toBe(2);
  expect(await fs.readdir(profile)).toEqual(['workspaces']);
  expect(await fs.readdir(path.dirname(path.dirname(await source())))).toEqual([
    id,
  ]);
});

test.each(['missing', 'corrupt'] as const)(
  'a %s workspace root does not register an empty workspace',
  async mode => {
    await database(exported, undefined, mode);
    expect(await commit(await ticket(fileRequest))).toEqual(invalid);
    expect(await fs.readdir(profile)).toEqual([]);
  }
);

test('legacy imports retain native metadata and update records', async () => {
  const db = new SqliteConnection(exported);
  try {
    await db.connect();
    await db.initVersion();
    await db.insertUpdates([{ data: document() }]);
  } finally {
    await db.close();
  }
  const made = await restore(fileRequest);
  const location = await getWorkspaceDBPath('workspace', made);
  const meta = path.join(path.dirname(location), 'meta.json');
  expect(await fs.readJSON(meta)).toMatchObject({
    id: made,
    mainDBPath: location,
  });
  const copy = new SqliteConnection(location);
  try {
    await copy.connect();
    expect(
      parseWorkspaceRootDocMeta(
        (await copy.getUpdates()).map(item => item.data)
      )
    ).toMatchObject({ name, pageCount: 1 });
  } finally {
    await copy.close();
  }
});

test('unreadable SQLite headers are skipped and their private staging directory is removed', async () => {
  await fs.writeFile(exported, 'not an AFFiNE database');
  expect(await commit(await ticket(fileRequest))).toEqual(invalid);
  expect(await fs.readdir(profile)).toEqual([]);
});

test('one selection cannot authorize simultaneous repeated imports', async () => {
  await database(exported);
  const token = await ticket(fileRequest);
  const [first, second] = await Promise.all([commit(token), commit(token)]);
  expect(first.status).toBe('imported');
  expect(second).toEqual(stale);
});

test('replacing a previously reviewed destination with a completed backup is atomic', async () => {
  await database(await source());
  await fs.writeFile(exported, 'previous');
  const token = await ticket(saveRequest);
  expect(await fs.readFile(exported, 'utf8')).toBe('previous');
  expect(await commit(token)).toEqual({ status: 'saved' });
  await verify(exported, id);
});

test('a symlink cannot turn another directory into the archive list', async () => {
  const base = path.join(root, 'unrelated');
  await database(path.join(base, id, 'storage.db'));
  const listed = path.join(profile, 'deleted-workspaces');
  await fs.symlink(base, listed, 'junction');
  expect(await list(0)).toEqual({ items: [], more: false });
  expect(
    await select({
      kind: 'recover',
      archive: { id, name, size: 0, modified: 0 },
    })
  ).toEqual({ status: 'missing-archive' });
});
