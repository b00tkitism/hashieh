import { createHash } from 'node:crypto';
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const source =
  process.env.AFFINE_PLUGIN_CATALOG &&
  resolve(root, process.env.AFFINE_PLUGIN_CATALOG);

async function brandApp(dist) {
  const html = join(dist, 'index.html');
  if (!(await stat(html)).isFile()) {
    throw new Error('Build the app first');
  }
  await copyFile(join(root, 'LICENSE'), join(dist, 'AFFiNE-LICENSE.txt'));
  await copyFile(
    join(root, 'packages/common/native/LICENSE'),
    join(dist, 'AFFiNE-NATIVE-LICENSE.txt')
  );
  const content = await readFile(html, 'utf8');
  await writeFile(
    html,
    content
      .replace(/<title>.*?<\/title>/, '<title>BetterAFFiNE</title>')
      .replace(
        /<meta (name|property)="(?:twitter|og):(?:image|url|site)"[^>]*>/g,
        ''
      )
      .replace(
        /(name|property)="((?:twitter|og):title)" content="[^"]*"/g,
        '$1="$2" content="BetterAFFiNE"'
      )
  );
  for (const size of [16, 32, 36, 48, 72, 96, 144, 192, 512]) {
    await copyFile(
      join(import.meta.dirname, `icons/${size}.png`),
      join(dist, `favicon-${size}.png`)
    );
  }
  await copyFile(
    join(import.meta.dirname, 'icons/180.png'),
    join(dist, 'apple-touch-icon.png')
  );
  await copyFile(
    join(import.meta.dirname, 'icons/app.ico'),
    join(dist, 'favicon.ico')
  );
  const pwa = join(dist, 'manifest.json');
  if ((await stat(pwa).catch(() => null))?.isFile()) {
    const manifest = JSON.parse(await readFile(pwa, 'utf8'));
    manifest.name = 'BetterAFFiNE';
    manifest.short_name = manifest.name;
    manifest.description =
      'Documents, whiteboards and databases with extension support.';
    if (!manifest.icons?.some(i => i.sizes === '512x512')) {
      (manifest.icons ??= []).push({
        src: '/favicon-512.png',
        sizes: '512x512',
        type: 'image/png',
      });
    }
    await writeFile(pwa, JSON.stringify(manifest, null, 2) + '\n');
  }
}

async function copyCatalog(target, desktop) {
  const entries = JSON.parse(
    await readFile(join(source, 'index.json'), 'utf8')
  );
  const seen = new Set();
  for (const entry of entries) {
    if (
      !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(entry.id) ||
      !entry.files?.['dist/renderer.js'] ||
      !entry.files?.['affine-plugin.json']
    ) {
      throw new Error('Expected an SDK-built catalog');
    }
    if (seen.has(entry.id)) {
      throw new Error(`Duplicate plugin: ${entry.id}`);
    }
    seen.add(entry.id);
    if (entry.sha256 && entry.sha256 !== entry.files['dist/renderer.js']) {
      throw new Error('Conflicting renderer hashes for ' + entry.id);
    }
    for (const [file, hash] of Object.entries(entry.files)) {
      if (!/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/.test(file)) {
        throw new Error('Invalid asset path');
      }
      if ((!desktop && file === 'dist/node.js') || file.endsWith('.d.ts')) {
        delete entry.files[file];
        continue;
      }
      const bytes = await readFile(join(source, entry.id, file));
      if (createHash('sha256').update(bytes).digest('hex') !== hash) {
        throw new Error('Integrity mismatch: ' + entry.id + '/' + file);
      }
      const dest = join(target, entry.id, file);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
    }
  }
  await writeFile(join(target, 'index.json'), JSON.stringify(entries, null, 2));
  return entries.length;
}

async function stageCatalog(name, dist) {
  const desktop = name === 'electron-renderer';
  // Capacitor recreates /plugins during copy and sync for Cordova shims.
  const native = name === 'ios' || name === 'android';
  const output = desktop
    ? join(root, 'packages/frontend/apps/electron/bundled-plugins')
    : join(dist, native ? 'affine-plugins' : 'plugins');
  if (!source) {
    if (desktop) {
      await rm(output, { recursive: true, force: true });
    }
    return;
  }

  const staging = `${output}.staging`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging);
  try {
    const count = await copyCatalog(staging, desktop);
    await rm(output, { force: true, recursive: true });
    await rename(staging, output);
    console.log(`${name}: ${count} plugins verified and staged`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const targets = process.argv.slice(2);
const supported = ['web', 'mobile', 'ios', 'android', 'electron-renderer'];
if (!targets.length || targets.some(name => !supported.includes(name))) {
  throw new Error(`Choose one or more of: ${supported.join(', ')}`);
}
for (const name of targets) {
  const dist = join(root, 'packages/frontend/apps', name, 'dist');
  await brandApp(dist);
  await stageCatalog(name, dist);
}
