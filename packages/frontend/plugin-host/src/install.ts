import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

import { unzipSync } from 'fflate';

import { fileLimit, limits } from './limits';
import { type Manifest, manifest, path } from './manifest';
import { readPackageFile } from './package-files';

const { package: limit, files: maxEntries } = limits;

export async function inspectFolder(root: string) {
  const bytes = await readPackageFile(
    join(root, 'affine-plugin.json'),
    limits.manifest
  );
  const parsed = manifest.parse(JSON.parse(bytes.toString()));
  for (const file of [
    parsed.main,
    parsed.node,
    parsed.contributes.settings?.$ref,
  ]) {
    if (!file) {
      continue;
    }
    const info = await lstat(join(root, file));
    if (!info.isFile()) {
      throw new Error(`Missing ${file}`);
    }
    if (info.size > fileLimit(file)) {
      throw new Error(`Plugin resource too large: ${file}`);
    }
  }
  return parsed;
}

export async function installFolder(
  root: string,
  source: string,
  hash: string | undefined,
  approve: (definition: Manifest) => Promise<boolean>,
  commit: (id: string, replace: () => Promise<void>) => Promise<void> = (
    _id,
    replace
  ) => replace()
) {
  const stage = join(root, '.install-' + randomUUID());
  await mkdir(stage, { recursive: true });
  let total = 0;
  let count = 0;
  const target = async (name: string, size: number) => {
    total += size;
    if (++count > maxEntries || total > limit || size > fileLimit(name)) {
      throw new Error('Plugin too large');
    }
    const file = join(stage, path.parse(name));
    await mkdir(dirname(file), { recursive: true });
    return file;
  };
  try {
    const url =
      !isAbsolute(source) && URL.canParse(source) ? new URL(source) : undefined;
    if (url && (url.protocol !== 'https:' || url.username || url.password)) {
      throw new Error('Use an HTTPS URL without credentials');
    }
    const local = url ? undefined : await lstat(source);
    if (local?.isDirectory()) {
      if (hash) {
        throw new Error('Cannot verify a ZIP digest against a folder');
      }
      const subpath = relative(source, stage);
      if (
        !isAbsolute(subpath) &&
        subpath !== '..' &&
        !subpath.startsWith(`..${sep}`)
      ) {
        throw new Error(
          'The source folder cannot contain the staging directory'
        );
      }
      let directories = 0;
      const walk = async (prefix: string): Promise<void> => {
        if (++directories > maxEntries) {
          throw new Error('Too many plugin directories');
        }
        for (const entry of await readdir(join(source, prefix), {
          withFileTypes: true,
        })) {
          if (entry.name === '.git' || entry.name === 'node_modules') {
            continue;
          }
          const name = path.parse(prefix + entry.name);
          if (entry.isDirectory()) {
            await walk(name + '/');
          } else if (entry.isFile()) {
            const file = join(source, name);
            const size = (await lstat(file)).size;
            const destination = await target(name, size);
            await copyFile(file, destination);
            if ((await lstat(destination)).size !== size) {
              throw new Error(`Plugin file changed while copying: ${name}`);
            }
          } else {
            throw new Error('Unsupported file type');
          }
        }
      };
      await walk('');
    } else {
      let bytes: Uint8Array;
      if (url) {
        if (!hash || !/^[a-f\d]{64}$/i.test(hash)) {
          throw new Error('Provide SHA-256 before downloading');
        }
        const res = await fetch(url.href, {
          signal: AbortSignal.timeout(30000),
          redirect: 'error',
          credentials: 'omit',
        });
        if (!res.ok || !res.body) {
          throw new Error(`Download HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let length = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }
          length += value.byteLength;
          if (length > limit) {
            await reader.cancel();
            throw new Error('Download too large');
          }
          chunks.push(value);
        }
        bytes = Buffer.concat(chunks);
      } else {
        if (!local?.isFile()) {
          throw new Error('Expected a regular ZIP file or folder');
        }
        bytes = await readPackageFile(source, limit);
      }
      const digest = createHash('sha256').update(bytes).digest('hex');
      if (hash && hash.toLowerCase() !== digest) {
        throw new Error('SHA-256 mismatch');
      }
      let size = 0;
      const files = new Set<string>();
      const archive = unzipSync(bytes, {
        filter: entry => {
          if (files.has(entry.name)) {
            throw new Error('Duplicate archive entry');
          }
          files.add(entry.name);
          if (files.size > maxEntries) {
            throw new Error('Too many archive entries');
          }
          if (entry.name.endsWith('/')) {
            return false;
          }
          path.parse(entry.name);
          if (entry.originalSize > fileLimit(entry.name)) {
            throw new Error(`Plugin resource too large: ${entry.name}`);
          }
          size += entry.originalSize;
          if (size > limit) {
            throw new Error('Archive exceeds size limit');
          }
          return true;
        },
      });
      for (const [name, data] of Object.entries(archive)) {
        await writeFile(await target(name, data.length), data, { flag: 'wx' });
      }
    }
    const definition = await inspectFolder(stage);
    if (!(await approve(definition))) {
      throw new Error('Install cancelled');
    }
    await commit(definition.id, () =>
      replaceFolder(stage, join(root, definition.id))
    );
    return definition.id;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function replaceFolder(stage: string, dir: string) {
  const old = stage + '-previous';
  const exists = await lstat(dir).then(
    () => true,
    () => false
  );
  if (exists) {
    await rename(dir, old);
  }
  try {
    await rename(stage, dir);
  } catch (err) {
    if (exists) {
      await rename(old, dir);
    }
    throw err;
  }
  await rm(old, { recursive: true, force: true });
}
