// Run every browser test of the plugin host that needs no build of an app:
//
//   node test/browsers.mjs [--webkit] [--sdk=<extensions repository>]
//     [--only=embeds,panels] [--jobs=2]
//
// Tests that take the SDK are left out, and named, without --sdk. The folder
// given there is also their AFFINE_SDK.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const option = name =>
  process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1];
const webkit = process.argv.includes('--webkit');
const sdk = option('sdk');
const only = option('only')?.split(',');
const jobs = Number(option('jobs') ?? 2);
const minutes = 25;

const both = [
  'canvas-custom',
  'canvas-extensions',
  'command-surfaces',
  'command-targets',
  'controls-browser',
  'credentials-browser',
  'custom-native',
  'custom-slots',
  'custom-transfer',
  'database-views',
  'editor-adapters',
  'editor-input',
  'embeds',
  'files-browser',
  'move-browser',
  'net-bodies-browser',
  'net-browser',
  'panels',
  'permissions-browser',
  'recovery-browser',
  'sortable-browser',
  'sortable-focus',
  'waiting-keys',
  'writer-browser',
];
/** These say something about Chromium, or drive it by its own protocol. */
const chromiumOnly = [
  'hidden-tab-browser',
  'lost-records-browser',
  'plain-http-browser',
  'presence-tab-browser',
];
const withSdk = ['mounts', 'updates-browser', 'workers-browser'];
const withSdkInChromium = ['developer-mode-browser'];
/** What needs a built app or no browser, and runs by itself. */
const elsewhere = [
  'browsers',
  'catalog-ui',
  'desktop-net',
  'e2e',
  'local-suite',
  'mobile',
  'perf',
  'recovery-desktop',
  'scale',
  'sdk-contract',
  'transfer',
  'views',
];
/** Parts of the tests above. */
const parts = [
  'blob-cases',
  'caret-table',
  'check-contributions',
  'clock',
  'custom-page',
  'editor-page',
  'editor-views',
  'idle-clock',
  'load-module',
  'sdk-manifest',
  'search-proof',
  'ui-bundle',
  'until',
  'virtual-list-table',
];

const known = new Set([
  ...both,
  ...chromiumOnly,
  ...withSdk,
  ...withSdkInChromium,
  ...elsewhere,
  ...parts,
]);
// So that nobody can add a test that never runs.
const unknown = (await readdir(import.meta.dirname))
  .filter(file => /^(?!zz-).*(?<!\.test|fixtures?)\.mjs$/.test(file))
  .map(file => file.slice(0, -'.mjs'.length))
  .filter(name => !known.has(name));
assert.deepEqual(unknown, [], 'Name these files in one of the lists above');

const needSdk = [...withSdk, ...(webkit ? [] : withSdkInChromium)];
const names = [
  ...both,
  ...(webkit ? [] : chromiumOnly),
  ...(sdk ? needSdk : []),
].filter(name => !only || only.includes(name));
assert(names.length, 'No such test');
if (!sdk) {
  console.log('Without --sdk, not run:', needSdk.join(', '));
}

/** GitHub shows its log only to who is signed in, but this to everyone. */
function report(name, result, output) {
  if (!process.env.GITHUB_ACTIONS) {
    return;
  }
  const lines = output.trim().split('\n');
  const at = lines.findIndex(line => /^not ok|Error\b/.test(line));
  const text = [
    result,
    ...(at < 0 ? lines.slice(-20) : lines.slice(at, at + 20)),
  ]
    .join('\n')
    .slice(0, 3000)
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
  console.log(`::error title=${name}::${text}`);
}

function run(name) {
  const args = [`${import.meta.dirname}/${name}.mjs`];
  if (needSdk.includes(name)) {
    args.push(sdk);
  }
  if (webkit) {
    args.push('--webkit');
  }
  const began = Date.now();
  return new Promise(done => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        PANEL_BROWSER: webkit ? 'webkit' : 'chromium',
        ...(sdk && { AFFINE_SDK: resolve(sdk) }),
      },
      timeout: minutes * 60_000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', text => (output += text));
    }
    child.on('close', (code, signal) => {
      const seconds = Math.round((Date.now() - began) / 1000);
      const result = code === 0 ? 'ok' : `FAILED (${signal ?? code})`;
      console.log(`${name}: ${result}, ${seconds} s`);
      if (code !== 0) {
        console.log(output.slice(-20_000));
        report(name, `${result}, ${seconds} s`, output);
      }
      done(code === 0 ? [] : [name]);
    });
  });
}

const failed = [];
const queue = [...names];
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) {
      failed.push(...(await run(queue.shift())));
    }
  })
);
console.log(`${names.length - failed.length} of ${names.length} passed`);
if (failed.length) {
  console.log('Failed:', failed.join(', '));
  process.exitCode = 1;
}
