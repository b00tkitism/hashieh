import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import * as esbuild from 'esbuild';

import { config, electronDir, mode, rootDir } from './common';
import { buildType } from './release-type.ts';

async function assertNoRuntimeWorkspaceDependencies() {
  const packageJson = JSON.parse(
    await fs.readFile(path.resolve(electronDir, 'package.json'), 'utf8')
  ) as { dependencies?: Record<string, string> };
  const workspaceDependencies = Object.entries(
    packageJson.dependencies ?? {}
  ).filter(([, version]) => version.startsWith('workspace:'));

  if (workspaceDependencies.length) {
    throw new Error(
      `Electron workspace dependencies must be bundled and declared as devDependencies: ${workspaceDependencies
        .map(([name]) => name)
        .join(', ')}`
    );
  }
}

async function buildLayers() {
  await assertNoRuntimeWorkspaceDependencies();
  const common = config();

  const define: Record<string, string> = {
    ...common.define,
    'process.env.NODE_ENV': `"${mode}"`,
    'process.env.BUILD_TYPE': JSON.stringify(buildType),
  };

  if (process.env.BUILD_TYPE_OVERRIDE) {
    define['process.env.BUILD_TYPE_OVERRIDE'] =
      `"${process.env.BUILD_TYPE_OVERRIDE}"`;
  }

  const metafile = process.env.METAFILE;

  const result = await esbuild.build({
    ...common,
    define: define,
    metafile: !!metafile,
  });
  const target = process.env.TARGET;
  const windows = target
    ? target.includes('windows')
    : process.platform === 'win32';
  execFileSync(
    'rustc',
    [
      '--edition=2024',
      '-O',
      '-C',
      'strip=symbols',
      ...(target ? ['--target', target] : []),
      path.join(rootDir, 'packages/frontend/plugin-host/native/shift.rs'),
      '-o',
      path.join(
        electronDir,
        'dist',
        windows ? 'plugin-shift.exe' : 'plugin-shift'
      ),
    ],
    { stdio: 'inherit' }
  );

  if (metafile) {
    await fs.writeFile(
      path.resolve(rootDir, `metafile-${Date.now()}.json`),
      JSON.stringify(result.metafile, null, 2)
    );
  }
}

await buildLayers();
console.log('Build layers done');
