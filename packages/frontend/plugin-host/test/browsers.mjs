// Run every browser test of the plugin host that needs no build of an app:
//
//   node test/browsers.mjs [--webkit | --both] [--sdk=<extensions repository>]
//     [--only=embeds,panels] [--jobs=2] [--part=2/6]
//
// Tests that take the SDK are left out, and named, without --sdk. The folder
// given there is also their AFFINE_SDK. Several computers can share the work:
// each of the parts 1/6 to 6/6 takes about as long, and together they are
// everything that the same command does without --part.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const option = name =>
  process.argv.find(arg => arg.startsWith(`--${name}=`))?.split('=')[1];
const engines = process.argv.includes('--both')
  ? ['chromium', 'webkit']
  : [process.argv.includes('--webkit') ? 'webkit' : 'chromium'];
const sdk = option('sdk');
const only = option('only')?.split(',');
const jobs = Number(option('jobs') ?? 2);
const minutes = 25;

const both = [
  'canvas-custom',
  'canvas-extensions',
  'caret-table',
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
  'virtual-list-table',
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
/** Tests that intentionally burn CPU run alone so they do not starve others. */
const exclusive = new Set(['recovery-browser']);
/** The tests in one file that takes long, by editor-page.mjs, in this many. */
const splits = { 'editor-input': 3 };
/** About how many seconds the longer tests take, all parts together. */
const costs = {
  'canvas-custom': 45,
  'canvas-extensions': 250,
  'caret-table': 55,
  'command-surfaces': 45,
  'command-targets': 50,
  'custom-native': 160,
  'custom-slots': 130,
  'editor-input': 480,
  panels: 80,
  'presence-tab-browser': 60,
  'recovery-browser': 280,
  'virtual-list-table': 50,
};
/** What needs a built app or no browser. Each has its own step on GitHub. */
const elsewhere = [
  'browsers',
  'catalog-ui',
  'desktop-net',
  'e2e',
  'local-suite',
  'lost-files',
  'mobile',
  'perf',
  'recovery-desktop',
  'scale',
  'sdk-contract',
  'transfer',
  'views',
];
/** Parts of the tests above. */
const helpers = [
  'blob-cases',
  'check-contributions',
  'clock',
  'custom-page',
  'editor-page',
  'editor-views',
  'idle-clock',
  'load-module',
  'product',
  'record-push-linux-driver', // Invoked by the isolated D-Bus test in record-push-linux.py.
  'sdk-manifest',
  'search-proof',
  'ui-bundle',
  'until',
];

const known = new Set([
  ...both,
  ...chromiumOnly,
  ...withSdk,
  ...withSdkInChromium,
  ...elsewhere,
  ...helpers,
]);
// So that nobody can add a test that never runs.
const unknown = (await readdir(import.meta.dirname))
  .filter(file => /^(?!zz-).*(?<!\.test|fixtures?)\.mjs$/.test(file))
  .map(file => file.slice(0, -'.mjs'.length))
  .filter(name => !known.has(name));
assert.deepEqual(unknown, [], 'Name these files in one of the lists above');
const workflow = await readFile(
  resolve(import.meta.dirname, '../../../../.github/workflows/extensions.yml'),
  'utf8'
);
assert.deepEqual(
  elsewhere.filter(name => !workflow.includes(`plugin-host/test/${name}.mjs`)),
  [],
  'extensions.yml does not run these'
);

const needSdk = [...withSdk, ...withSdkInChromium];
const all = engines.flatMap(engine =>
  [
    ...both,
    ...withSdk,
    ...(engine === 'chromium' ? [...chromiumOnly, ...withSdkInChromium] : []),
  ]
    .filter(name => !only || only.includes(name))
    .filter(name => sdk || !needSdk.includes(name))
    .flatMap(name => {
      const parts = splits[name] ?? 1;
      return Array.from({ length: parts }, (_, index) => ({
        name,
        engine,
        part: parts > 1 ? `${index + 1}/${parts}` : undefined,
        cost: (costs[name] ?? 20) / parts,
      }));
    })
);
assert(all.length, 'No such test');
if (!sdk) {
  console.log('Without --sdk, not run:', needSdk.join(', '));
}

/** Give each test to the computer that has the least to do so far. */
function share(tests, computers) {
  const shares = Array.from({ length: computers }, () => ({
    cost: 0,
    tests: [],
  }));
  for (const test of tests.toSorted((a, b) => b.cost - a.cost)) {
    const least = shares.reduce((a, b) => (b.cost < a.cost ? b : a));
    least.tests.push(test);
    least.cost += test.cost;
  }
  return shares.map(({ tests }) => tests);
}

const [part, parts] = (option('part') ?? '1/1').split('/').map(Number);
assert(
  Number.isInteger(parts) && Number.isInteger(part) && part > 0,
  '--part is not like 2/6'
);
assert(part <= parts, `There is no part ${part}/${parts}`);
const queue = share(all, parts)[part - 1];
const total = queue.length;
assert(total, 'Nothing is left for this part');
if (parts > 1) {
  console.log(`Part ${part}/${parts}: ${total} of ${all.length}`);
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

/**
 * What is wrong with what the part of a test says about itself. Each part has
 * to know how many checks there are, and to have run its share of them.
 */
const counts = new Map();
function partProblem({ name, engine, part }, output) {
  const [index, parts] = part.split('/').map(Number);
  const [, said, ran, count] =
    output.match(/^Part (\S+): (\d+) of (\d+) checks$/m) ?? [];
  if (said !== part) {
    return 'It did not say which part it ran';
  }
  if (Number(ran) !== Math.ceil((count - index + 1) / parts)) {
    return `It ran ${ran} of ${count} checks`;
  }
  const key = `${name} ${engine}`;
  const others = counts.get(key) ?? count;
  counts.set(key, count);
  return others === count
    ? undefined
    : `Another part counted ${others} checks, not ${count}`;
}

function run(test) {
  const { name, engine, part } = test;
  const title = [name, part, engines.length > 1 && engine]
    .filter(Boolean)
    .join(' ');
  const args = [`${import.meta.dirname}/${name}.mjs`];
  if (needSdk.includes(name)) {
    args.push(sdk);
  }
  if (engine === 'webkit') {
    args.push('--webkit');
  }
  const began = Date.now();
  return new Promise(done => {
    const child = spawn(process.execPath, args, {
      env: {
        ...process.env,
        PANEL_BROWSER: engine,
        BA_PART: part,
        BA_ONLY: undefined,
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
      const problem =
        code !== 0
          ? `FAILED (${signal ?? code})`
          : part && partProblem(test, output);
      const result = `${problem ?? 'ok'}, ${seconds} s`;
      console.log(`${title}: ${result}`);
      if (problem) {
        console.log(output.slice(-20_000));
        report(title, result, output);
        failed.push(title);
      }
      done();
    });
  });
}

const failed = [];
const alone = queue.filter(test => exclusive.has(test.name));
const shared = queue.filter(test => !exclusive.has(test.name));
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (shared.length) {
      await run(shared.shift());
    }
  })
);
for (const test of alone) {
  await run(test);
}
console.log(`${total - failed.length} of ${total} passed`);
if (failed.length) {
  console.log('Failed:', failed.join(', '));
  process.exitCode = 1;
}
