import { createHash, createPublicKey, verify } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const checkout = resolve(import.meta.dirname, '../..');
const metadata = 'affine-plugin.json';
const digest = /^[a-f0-9]{64}$/;
const releaseKeys = [
  'version',
  'sdkVersion',
  'requiredFeatures',
  'engines',
  'platforms',
  'files',
  'sha256',
  'signature',
];
const headKeys = [
  ...releaseKeys,
  'id',
  'releases',
  'enabled',
  'revoked',
  'zipSha256',
];

function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sameList(actual, expected) {
  if (actual === undefined || expected === undefined)
    return actual === expected;
  return (
    Array.isArray(actual) &&
    actual.every(value => typeof value === 'string') &&
    isDeepStrictEqual([...actual].sort(), [...expected].sort())
  );
}

// Use the host's data-only validators. Never import code from the catalog.
function validators() {
  const cli = createRequire(new URL('../cli/package.json', import.meta.url));
  const { require: load } = cli('tsx/cjs/api');
  const source = '../../packages/frontend/plugin-host/src/';
  return {
    ...load(source + 'manifest.ts', import.meta.url),
    ...load(source + 'limits.ts', import.meta.url),
    ...load(source + 'isolated-contract.ts', import.meta.url),
    ...load(source + 'signature.ts', import.meta.url),
  };
}

function catalogRoot(directory) {
  if (
    typeof directory !== 'string' ||
    !directory.trim() ||
    directory !== directory.trim() ||
    /^[\\/]{2}/.test(directory) ||
    (/^[a-z][a-z0-9+.-]*:/i.test(directory) &&
      !(sep === '\\' && /^[a-z]:[\\/]/i.test(directory)))
  ) {
    throw new Error('AFFINE_DEPLOYMENT_PLUGINS must be a local directory');
  }
  const folder = resolve(checkout, directory);
  if (!lstatSync(folder).isDirectory())
    throw new Error('Expected a local catalog directory');
  return realpathSync(folder);
}

// All path components have already passed the package name / path checks.
// Reject symlinks, including intermediate directories and retained releases.
function read(root, name, maximum) {
  const parts = name.split('/');
  const leaf = parts.pop();
  let dir = root;
  for (const component of parts) {
    dir = join(dir, component);
    if (!lstatSync(dir).isDirectory())
      throw new Error('Invalid catalog directory ' + name);
  }
  const file = join(dir, leaf);
  const info = lstatSync(file);
  if (!info.isFile() || info.size > maximum || realpathSync(file) !== file)
    throw new Error('Invalid or oversized catalog file ' + name);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const current = fstatSync(fd);
    if (
      current.dev !== info.dev ||
      current.ino !== info.ino ||
      current.size !== info.size
    )
      throw new Error('Catalog changed during build ' + name);
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) throw new Error('Truncated catalog file ' + name);
      offset += count;
    }
    if (fstatSync(fd).size !== bytes.length)
      throw new Error('Catalog changed during build ' + name);
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function text(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function checkRelease(entry, head) {
  const allowed = head ? headKeys : [...releaseKeys, 'path'];
  if (
    !record(entry) ||
    Object.keys(entry).some(key => !allowed.includes(key)) ||
    typeof entry.version !== 'string' ||
    !record(entry.files) ||
    !Object.hasOwn(entry.files, metadata) ||
    (head && entry.sha256 === undefined) ||
    (!head && entry.sdkVersion === undefined)
  ) {
    throw new Error('Incomplete deployment catalog release');
  }
}

/** Build only from verified local bytes. Release selection belongs to each client. */
export function deploymentPack(directory) {
  const files = Object.create(null);
  if (directory === undefined) return JSON.stringify({ entries: [], files });
  const root = catalogRoot(directory);
  const {
    limits,
    fileLimit,
    identifier,
    path,
    manifest,
    programFile,
    maxProgramBytes,
    validateIsolatedProgram,
    signedMessage,
  } = validators();
  const entries = JSON.parse(text(read(root, 'index.json', limits.index)));
  if (
    !Array.isArray(entries) ||
    !entries.length ||
    entries.length > limits.plugins
  )
    throw new Error('Invalid or empty deployment catalog');

  // Bound both the final payload and the total work on repeated files / ZIPs.
  let packBudget = limits.package;
  let readBudget = 4 * limits.package;
  function checked(name, hash, limit) {
    if (typeof hash !== 'string' || !digest.test(hash))
      throw new Error('Invalid SHA-256 for ' + name);
    const bytes = read(root, name, Math.min(limit, readBudget));
    readBudget -= bytes.length;
    if (createHash('sha256').update(bytes).digest('hex') !== hash)
      throw new Error('Integrity mismatch for ' + name);
    return bytes;
  }

  function add(id, entry, folder) {
    const names = Object.keys(entry.files);
    if (names.length > limits.files) throw new Error('Too many files in ' + id);
    let remaining = limits.package;
    const bytes = new Map();
    for (const name of names) {
      if (!path.safeParse(name).success)
        throw new Error('Invalid package path in ' + id);
      const hash = entry.files[name];
      const limit = name === programFile ? maxProgramBytes : fileLimit(name);
      const data = checked(folder + name, hash, Math.min(remaining, limit));
      remaining -= data.length;
      bytes.set(name, data);
      if (!Object.hasOwn(files, hash)) {
        packBudget -= data.length;
        if (packBudget < 0)
          throw new Error('Deployment pack exceeds the size limit');
        files[hash] = data.toString('base64');
      }
    }

    const parsed = manifest.safeParse(JSON.parse(text(bytes.get(metadata))));
    if (!parsed.success)
      throw new Error('Invalid deployment manifest for ' + id);
    const m = parsed.data;
    const ranked = entry.path !== undefined || entry.releases?.length;
    const refs = [
      m.main,
      ...Object.values(m.locales ?? {}),
      ...(m.lazyAssets ?? []),
    ];
    if (m.contributes.settings) refs.push(m.contributes.settings.$ref);
    if (
      m.id !== id ||
      m.version !== entry.version ||
      refs.some(name => !bytes.has(name)) ||
      (entry.sha256 !== undefined && entry.sha256 !== entry.files[m.main]) ||
      (entry.sdkVersion !== undefined && entry.sdkVersion !== m.sdkVersion) ||
      !sameList(entry.requiredFeatures, m.requiredFeatures) ||
      ((ranked || entry.platforms !== undefined) &&
        !sameList(entry.platforms, m.platforms)) ||
      ((ranked || entry.engines !== undefined) &&
        !isDeepStrictEqual(entry.engines, m.engines))
    )
      throw new Error('Manifest disagrees with catalog for ' + id);

    if (m.tier === 'isolated') {
      if (bytes.size !== 2)
        throw new Error('Unexpected isolated package files');
      validateIsolatedProgram(m, JSON.parse(text(bytes.get(programFile))));
    } else if (bytes.has(programFile) || !text(bytes.get(m.main)).trim()) {
      throw new Error('Invalid renderer for ' + id);
    }
    for (const name of new Set(Object.values(m.locales ?? {})))
      JSON.parse(text(bytes.get(name)));
    if (m.contributes.settings)
      JSON.parse(text(bytes.get(m.contributes.settings.$ref)));

    if (
      entry.signature !== undefined &&
      (!m.publisherKey ||
        typeof entry.signature !== 'string' ||
        !/^[a-zA-Z0-9+/]{86}==$/.test(entry.signature) ||
        !verify(
          null,
          signedMessage(id, m.version, entry.files),
          createPublicKey({
            format: 'jwk',
            key: {
              kty: 'OKP',
              crv: 'Ed25519',
              x: Buffer.from(m.publisherKey, 'base64').toString('base64url'),
            },
          }),
          Buffer.from(entry.signature, 'base64')
        ))
    )
      throw new Error('Invalid publisher signature for ' + id);
  }

  const seen = new Set();
  for (const entry of entries) {
    checkRelease(entry, true);
    const { id, enabled, revoked = [], releases = [] } = entry;
    if (
      !identifier.safeParse(id).success ||
      seen.has(id) ||
      (enabled !== undefined && typeof enabled !== 'boolean') ||
      !Array.isArray(revoked) ||
      !revoked.every(
        hash =>
          typeof hash === 'string' && /^(?:sha256:)?[a-f0-9]{64}$/.test(hash)
      ) ||
      !Array.isArray(releases) ||
      releases.length > 5 ||
      (releases.length && !entry.sdkVersion)
    )
      throw new Error('Invalid or duplicate deployment catalog entry');
    seen.add(id);
    add(id, entry, id + '/');
    if (entry.zipSha256 !== undefined)
      checked(id + '.zip', entry.zipSha256, limits.package);
    const versions = new Set([entry.version]);
    for (const release of releases) {
      checkRelease(release, false);
      const folder =
        'releases/' + id + '/' + release.version.replace(/[^\w.-]/g, '_');
      if (
        versions.has(release.version) ||
        release.path !== folder + '/' ||
        !path.safeParse(folder).success
      )
        throw new Error('Invalid retained release of ' + id);
      versions.add(release.version);
      add(id, release, release.path);
    }
  }
  return JSON.stringify({ entries, files });
}

// DefinePlugin takes JavaScript source. Quote the serialized catalog so the
// lazy client receives a string, without compiling package code in the build.
export function deploymentDefinitions(enabled, directory) {
  return enabled
    ? { __AFFINE_DEPLOYMENT_PACK__: JSON.stringify(deploymentPack(directory)) }
    : {};
}
