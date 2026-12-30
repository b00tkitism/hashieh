import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { buildType, ROOT } from './make-env.js';

// Use a certificate in the current user's Windows certificate store. Private
// key material and certificate passwords never need to enter the build tree.
const thumbprint = process.env.BETTERAFFINE_CERT_THUMBPRINT;
if (!thumbprint || !/^[0-9a-f]{40}$/i.test(thumbprint)) {
  throw new Error(
    'Set BETTERAFFINE_CERT_THUMBPRINT to a Windows signing certificate'
  );
}
const tool = process.env.SIGNTOOL || 'signtool.exe';
const timestamp = process.env.BETTERAFFINE_TIMESTAMP_URL;
if (!timestamp || new URL(timestamp).protocol !== 'https:') {
  throw new Error(
    'Set BETTERAFFINE_TIMESTAMP_URL to an HTTPS timestamp service'
  );
}
const run = promisify(execFile);
const installers = process.argv.includes('--installers');
const workdir = path.join(
  ROOT,
  'out',
  buildType,
  ...(installers ? ['make'] : [])
);
const files = (await readdir(workdir, { recursive: true })).filter(
  file =>
    (installers || !file.startsWith('make' + path.sep)) &&
    /\.(?:exe|node|dll|msi)$/i.test(file)
);
if (!files.length) {
  throw new Error(`No Windows binaries in ${workdir}`);
}
for (const file of files) {
  const target = path.join(workdir, file);
  await run(tool, [
    'sign',
    '/sha1',
    thumbprint,
    '/fd',
    'SHA256',
    '/tr',
    timestamp,
    '/td',
    'SHA256',
    target,
  ]);
  await run(tool, ['verify', '/pa', target]);
}
