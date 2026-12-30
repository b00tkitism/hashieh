import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, resolve } from 'node:path';
const cwd = resolve(import.meta.dirname, '../../../..');
const mobile = process.argv.includes('--mobile');
const root = resolve(
  cwd,
  process.env.AFFINE_SUITE_DIST ??
    `packages/frontend/apps/${mobile ? 'mobile' : 'web'}/dist`
);
const mime = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
};
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    let path = resolve(root, '.' + decodeURIComponent(url.pathname));
    if (url.pathname.startsWith('/api/') || url.pathname === '/graphql') {
      throw new Error('offline');
    }
    if (!extname(path)) {
      path = join(root, 'index.html');
    }
    if (!path.startsWith(root + '/') || !(await stat(path)).isFile()) {
      throw new Error('missing');
    }
    res.setHeader(
      'content-type',
      mime[extname(path)] ?? 'application/octet-stream'
    );
    createReadStream(path).pipe(res);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log('Isolated Playwright origin', url);
  const child = spawn(
    process.execPath,
    [
      'node_modules/@playwright/test/cli.js',
      'test',
      '--config',
      `tests/affine-${mobile ? 'mobile' : 'local'}/playwright.config.ts`,
      '--workers=2',
      '--timeout=90000',
      '--retries=1',
      ...process.argv.slice(2).filter(arg => arg !== '--mobile'),
    ],
    { cwd, env: { ...process.env, AFFINE_TEST_URL: url }, stdio: 'inherit' }
  );
  child.on('exit', code => {
    server.close();
    server.closeAllConnections();
    process.exitCode = code ?? 1;
  });
});
