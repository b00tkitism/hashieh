import path from 'node:path';

import {
  DocStorage,
  DocStoragePool,
  parseWorkspaceRootDocMeta,
  SqliteConnection,
  ValidationResult,
} from '@affine/native';
import fs from 'fs-extra';
import { nanoid } from 'nanoid';

import {
  getAppDataPath,
  getSpaceDBPath,
  getWorkspaceDBPath,
} from '../workspace/meta';

export type BackupOutcome =
  | { status: 'saved' }
  | { status: 'imported'; workspaceId: string }
  | {
      status:
        | 'unsupported-file'
        | 'invalid-workspace'
        | 'missing-archive'
        | 'stale'
        | 'failed';
    };

function hasRoot(records: Uint8Array[]) {
  if (!records.length) return false;
  try {
    return parseWorkspaceRootDocMeta(records).pageCount != null;
  } catch {
    return false;
  }
}

async function validRoot(file: string, id: string) {
  const { snapshot, updates } =
    await new DocStoragePool().readDocRecordsReadonly(file, id);
  return hasRoot([
    ...(snapshot ? [snapshot.bin] : []),
    ...updates.map(item => item.bin),
  ]);
}

async function remap(file: string, id: string) {
  const pool = new DocStoragePool();
  try {
    await pool.connect(id, file);
    await pool.setSpaceId(id, id);
    await pool.checkpoint(id);
  } finally {
    await pool.disconnect(id);
  }
  return validRoot(file, id);
}

/** Work only on private copies. Opening a database in WAL mode can create
 * sidecars even on a read, and a schema alone doesn't prove a workspace
 * root is present. Publish a complete, validated directory just once. */
export async function restoreDatabase(
  source: string,
  current: () => Promise<boolean>
): Promise<BackupOutcome> {
  const id = nanoid(16);
  const staging = await fs.mkdtemp(
    path.join(await getAppDataPath(), '.workspace-load-')
  );
  const ready = path.join(staging, 'ready');
  const staged = path.join(ready, 'storage.db');
  const input = path.join(staging, 'selected.db');
  try {
    await fs.copyFile(source, input);
    if (await fs.pathExists(source + '-wal'))
      await fs.copyFile(source + '-wal', input + '-wal');
    if (!(await current())) return { status: 'stale' };
    const storage = new DocStorage(input);
    // A truncated or non-SQLite selection can fail while reading sqlite_schema.
    // Report the database as skipped and never surface native file errors.
    const modern = await storage.validate().catch(() => false);
    const destination = modern
      ? await getSpaceDBPath('local', 'workspace', id)
      : await getWorkspaceDBPath('workspace', id);
    await fs.mkdir(ready);
    if (modern) {
      if (!(await storage.validateImportSchema().catch(() => false)))
        return { status: 'invalid-workspace' };
      await storage.vacuumInto(staged);
      if (!(await remap(staged, id))) return { status: 'invalid-workspace' };
    } else {
      if ((await SqliteConnection.validate(input)) !== ValidationResult.Valid)
        return { status: 'invalid-workspace' };
      const connection = new SqliteConnection(input);
      try {
        if (!(await connection.validateImportSchema().catch(() => false)))
          return { status: 'invalid-workspace' };
        await connection.connect();
        if (!hasRoot((await connection.getUpdates()).map(item => item.data)))
          return { status: 'invalid-workspace' };
        await connection.vacuumInto(staged);
      } finally {
        await connection.close();
      }
      await fs.writeJSON(path.join(ready, 'meta.json'), {
        id,
        mainDBPath: destination,
      });
    }
    const folder = path.dirname(destination);
    await fs.ensureDir(path.dirname(folder));
    if (!(await current()) || (await fs.pathExists(folder)))
      return { status: 'stale' };
    await fs.rename(ready, folder);
    return { status: 'imported', workspaceId: id };
  } finally {
    await fs.remove(staging);
  }
}

/** SQLite's snapshot includes committed WAL records. Keep an existing
 * destination in place until the complete replacement is ready. */
export async function saveDatabase(
  workspaceId: string,
  destination: string,
  current: () => Promise<boolean>
): Promise<BackupOutcome> {
  const source = await getSpaceDBPath('local', 'workspace', workspaceId);
  const storage = new DocStorage(source);
  if (!(await storage.validate())) return { status: 'invalid-workspace' };
  const staging = await fs.mkdtemp(
    path.join(path.dirname(destination), '.workspace-save-')
  );
  const staged = path.join(staging, 'backup.affine');
  try {
    await storage.vacuumInto(staged);
    if (!(await validRoot(staged, workspaceId)))
      return { status: 'invalid-workspace' };
    if (!(await current())) return { status: 'stale' };
    await fs.rename(staged, destination);
    return { status: 'saved' };
  } finally {
    await fs.remove(staging);
  }
}
