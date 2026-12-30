import path from 'node:path';

import { parseWorkspaceRootDocMeta } from '@affine/native';
import fs from 'fs-extra';
import { nanoid } from 'nanoid';

import {
  isPathInsideBase,
  resolveExistingPathInBase,
} from '../../shared/utils';
import { mainRPC } from '../main-rpc';
import { getDocStoragePool } from '../nbstore';
import {
  getAppDataPath,
  getDeletedWorkspacesBasePath,
} from '../workspace/meta';
import {
  type BackupOutcome,
  restoreDatabase,
  saveDatabase,
} from './backup-database';

export type BackupArchive = {
  id: string;
  name: string;
  size: number;
  modified: number;
};

type Labels = { title: string; message: string; button: string };
export type BackupRequest =
  | ({ kind: 'export'; id: string; name: string } & Labels)
  | ({ kind: 'import' } & Labels)
  | { kind: 'recover'; archive: BackupArchive };
export type BackupOffer =
  | { status: 'selected'; token: string; name: string; size?: number }
  | {
      status:
        | 'cancelled'
        | 'stale'
        | 'missing-archive'
        | 'unsupported-file'
        | 'failed';
    };
export type ArchivePage = { items: BackupArchive[]; more: boolean };

type Choice = {
  file: string;
  revision: string;
  exportId?: string;
  timer: ReturnType<typeof setTimeout>;
};
const choices = new Map<string, Choice>();
const validId = (id: string) =>
  typeof id === 'string' &&
  id !== '.' &&
  id !== '..' &&
  /^[a-zA-Z0-9._~-]{1,512}$/.test(id);

async function regularFile(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error('Expected a regular file');
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

/** Detect replacement of the chosen database, its parent or pending SQLite
 * records between the picker, review and commit. No location leaves here. */
async function revision(file: string, writing: boolean) {
  const parent = path.dirname(file);
  if ((await fs.realpath(parent)) !== parent) return;
  const dir = await fs.stat(parent);
  const [db, wal, shared, journal] = await Promise.all([
    regularFile(file),
    regularFile(file + '-wal'),
    regularFile(file + '-shm'),
    regularFile(file + '-journal'),
  ]);
  if (journal || (writing && (wal || shared))) return;
  const stats = [db, wal];
  return JSON.stringify([
    dir.dev,
    dir.ino,
    ...stats.map(
      stat =>
        stat && [stat.dev, stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size]
    ),
  ]);
}

async function outsideApp(selected: string) {
  const parent = await fs.realpath(path.dirname(selected));
  const file = path.join(parent, path.basename(selected));
  const root = await fs.realpath(await getAppDataPath());
  if (
    isPathInsideBase(root, file, {
      caseInsensitive: process.platform !== 'linux',
    })
  )
    return;
  return file;
}

async function archiveFile(id: string) {
  if (!validId(id)) return;
  const base = await getDeletedWorkspacesBasePath();
  const folder = path.join(base, id);
  try {
    if (
      !(await fs.lstat(base)).isDirectory() ||
      !(await fs.lstat(folder)).isDirectory()
    )
      return;
    const source = path.join(folder, 'storage.db');
    if (!(await regularFile(source))) return;
    return await resolveExistingPathInBase(base, source);
  } catch {
    return;
  }
}

async function readArchive(id: string) {
  const file = await archiveFile(id);
  if (!file) return;
  const stat = await regularFile(file);
  if (!stat) return;
  let name = '';
  try {
    const { snapshot, updates } =
      await getDocStoragePool().readDocRecordsReadonly(file, id);
    const meta = parseWorkspaceRootDocMeta([
      ...(snapshot ? [snapshot.bin] : []),
      ...updates.map(update => update.bin),
    ]);
    name = meta.name ?? '';
  } catch {
    // Older backups may not have a readable header. Inspect the database
    // schema only when a person explicitly selects the archive.
  }
  return {
    file,
    archive: { id, name, size: stat.size, modified: stat.mtimeMs },
  };
}

export async function workspaceArchivePage(
  offset: number
): Promise<ArchivePage> {
  const size = 12;
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new Error('Invalid archive page');
  const root = await getDeletedWorkspacesBasePath();
  if (!(await fs.pathExists(root)) || !(await fs.lstat(root)).isDirectory())
    return { items: [], more: false };
  const names = (await fs.readdir(root, { withFileTypes: true }))
    .filter(item => item.isDirectory() && validId(item.name))
    .map(item => item.name)
    .sort();
  const items: BackupArchive[] = [];
  for (const id of names.slice(offset, offset + size)) {
    const row = await readArchive(id);
    if (row) items.push(row.archive);
  }
  return { items, more: offset + size < names.length };
}

export async function discardWorkspaceBackup(token: string): Promise<void> {
  const choice = choices.get(token);
  if (!choice) return;
  choices.delete(token);
  clearTimeout(choice.timer);
}

/** Nothing is written by a picker. The renderer gets one short-lived
 * choice, never an arbitrary path API or an open file handle. */
export async function selectWorkspaceBackup(
  request: BackupRequest
): Promise<BackupOffer> {
  try {
    let file: string | undefined;
    let exportId: string | undefined;
    if (request.kind === 'recover') {
      const expected = request.archive;
      const row = await readArchive(expected.id);
      if (!row) return { status: 'missing-archive' };
      if (
        row.archive.modified !== expected.modified ||
        row.archive.size !== expected.size ||
        row.archive.name !== expected.name
      )
        return { status: 'stale' };
      file = row.file;
    } else {
      const options = {
        title: request.title,
        message: request.message,
        buttonLabel: request.button,
      };
      if (request.kind === 'export') {
        if (!validId(request.id)) return { status: 'failed' };
        const safe = request.name
          .replace(/[/\\?%*:|"<>\p{Cc}\p{Bidi_Control}]/gu, '-')
          .slice(0, 72);
        const choice = await mainRPC.showSaveDialog({
          ...options,
          properties: ['showOverwriteConfirmation'],
          showsTagField: false,
          filters: [{ extensions: ['affine'], name: 'AFFiNE' }],
          defaultPath: (safe || request.id) + '.affine',
        });
        if (choice.canceled || !choice.filePath) return { status: 'cancelled' };
        file = await outsideApp(choice.filePath);
        exportId = request.id;
      } else if (request.kind === 'import') {
        const choice = await mainRPC.showOpenDialog({
          ...options,
          properties: ['openFile'],
          filters: [{ extensions: ['affine', 'db'], name: 'AFFiNE' }],
        });
        if (choice.canceled || !choice.filePaths?.[0])
          return { status: 'cancelled' };
        file = await outsideApp(choice.filePaths[0]);
      }
      if (
        !file ||
        !(exportId ? ['.affine'] : ['.affine', '.db']).includes(
          path.extname(file).toLowerCase()
        )
      )
        return { status: 'unsupported-file' };
    }
    const stat = await regularFile(file);
    if (!stat && !exportId) return { status: 'unsupported-file' };
    const stamp = await revision(file, !!exportId);
    if (!stamp) return { status: 'unsupported-file' };
    if (choices.size >= 16) return { status: 'failed' };
    const token = nanoid(28);
    const timer = setTimeout(() => {
      choices.delete(token);
    }, 120000);
    timer.unref();
    choices.set(token, { file, revision: stamp, exportId, timer });
    return {
      status: 'selected',
      token,
      name: path.basename(file),
      size: stat?.size,
    };
  } catch {
    return { status: 'failed' };
  }
}

export async function commitWorkspaceBackup(
  token: string
): Promise<BackupOutcome> {
  const choice = choices.get(token);
  if (!choice) return { status: 'stale' };
  await discardWorkspaceBackup(token);
  const { file, revision: expected, exportId } = choice;
  const current = async () => (await revision(file, !!exportId)) === expected;
  try {
    if (!(await current())) return { status: 'stale' };
    return exportId
      ? await saveDatabase(exportId, file, current)
      : await restoreDatabase(file, current);
  } catch {
    return { status: 'failed' };
  }
}
