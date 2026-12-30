// The plugin kit was called "@affine-ext" before its first publication. What the
// app and this README tell plugin authors must use the new name, and plugins
// that were built under the first one must go on working.
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const host = resolve(import.meta.dirname, '..');
const fork = resolve(host, '../../..');
const old =
  /@affine-ext|affine-ext-|affine-plugin|AFFINE_PLUGIN_(?:OUTPUT|KEY)|\.affine-dev/;

/** What keeps its name. Authors meet only the first two. */
const allowed = [
  // The manifest.
  /affine-plugin\.json/g,
  // The address of a plugin's source in the developer tools.
  /affine-plugin:\/\//g,
  // This package, which only the fork uses.
  /@affine-ext\\?\/host\b/g,
  // Signed text, and names of channels, databases and folders.
  /affine-plugin-(?:signature|local|secrets|callback|approvals|sign-in|presence-tab|net|tool)\b/g,
  /affine-plugins\b/g,
  // The host's private dialog event.
  /'affine-ext-dismissed'/g,
  // Private classes and elements of the host.
  /(?<!--)affine-ext-(?:add|block|caret|cell|completions|database-view|frame|inline|marker|mode|mount|panel|retry|sheet|slot|toasts)\b/g,
  /--affine-ext-marker-count\b/g,
];

const leftovers = (name, text) =>
  text.split('\n').flatMap((line, index) => {
    const rest = allowed.reduce((now, known) => now.replace(known, ''), line);
    return old.test(rest) ? [`${name}:${index + 1}: ${line.trim()}`] : [];
  });

test('the app and its guides do not use the first name of the kit', async () => {
  const files = [
    join(host, 'README.md'),
    join(fork, 'tools/extensions/README.md'),
    join(fork, 'tools/extensions/bundle-test-host.mjs'),
    join(fork, 'packages/frontend/i18n/src/i18n.gen.ts'),
  ];
  const texts = join(fork, 'packages/frontend/i18n/src/resources');
  for (const folder of [texts, join(host, 'src')]) {
    const names = await readdir(folder);
    assert(names.length > 10, `${folder} was not read`);
    files.push(...names.map(name => join(folder, name)));
  }
  const found = [];
  for (const file of files) {
    if (/\.(?:json|tsx?|mjs|md)$/.test(file)) {
      found.push(...leftovers(file, await readFile(file, 'utf8')));
    }
  }
  assert.deepEqual(found, []);
});

test('a leftover of the first name is found', () => {
  for (const text of [
    'Run affine-plugin dev --serve',
    "from '@affine-ext/api'",
    'var(--affine-ext-text)',
    'var(--affine-ext-dismissed)',
    "'affine-ext-dismissed-extra'",
  ]) {
    assert.equal(leftovers('text', text).length, 1, text);
  }
});

test('plugins built under the first name find their theme variables', async () => {
  const { themeStyle, themeTokens } = await import('../src/theme.ts');
  const value = name =>
    themeStyle.split(/[{;}]/).find(rule => rule.startsWith(`${name}:`));
  // Those that the plugins of the first test versions use. Never shorten this.
  const first =
    'surface subtle text muted line hover accent on-accent danger radius font';
  for (const token of first.split(' ')) {
    const now = `--hashieh-ext-${token}`;
    assert(now in themeTokens, now);
    assert.equal(
      value(`--affine-ext-${token}`)?.replace('--affine-', '--hashieh-'),
      value(now),
      token
    );
  }
});
