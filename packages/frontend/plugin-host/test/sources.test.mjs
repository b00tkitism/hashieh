import { readdir } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

// Other tests bundle single modules and replace the app around them. Nothing
// else loads runtime.tsx, which every client imports.
test('every host module parses and finds the exports it imports from the others', async () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const files = await readdir(src, { recursive: true });
  await build({
    entryPoints: files
      .filter(file => /\.tsx?$/.test(file))
      .map(file => resolve(src, file)),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    outdir: 'unused',
    logLevel: 'silent',
    plugins: [
      {
        name: 'host-only',
        setup({ onResolve }) {
          onResolve({ filter: /.*/ }, ({ path, importer }) =>
            importer &&
            !(
              path.startsWith('.') &&
              resolve(dirname(importer), path).startsWith(src + sep)
            )
              ? { path, external: true }
              : undefined
          );
        },
      },
    ],
  });
});
