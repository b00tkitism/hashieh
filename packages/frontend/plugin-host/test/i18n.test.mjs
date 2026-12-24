import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { createDevice } from './device-fixture.mjs';
import { loadModule } from './load-module.mjs';

const root = 'https://texts.test/web/plugins/';
const id = 'org.example.texts';

const wait = async check => {
  for (let i = 0; i < 100 && !check(); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert(check(), 'timed out');
};

test('a language tag picks the closest texts', async () => {
  const { matchLocale } = await loadModule('../src/i18n.ts');
  const tags = ['en', 'fa', 'zh-Hans', 'zh-Hant', 'pt-BR'];
  for (const [language, tag] of [
    ['fa', 'fa'],
    ['fa-IR', 'fa'],
    ['EN-us', 'en'],
    ['zh-CN', 'zh-Hans'],
    ['zh', 'zh-Hans'],
    ['zh-TW', 'zh-Hant'],
    ['zh-Hant-HK', 'zh-Hant'],
    ['pt', 'pt-BR'],
    ['de', undefined],
  ]) {
    assert.equal(matchLocale(tags, language), tag, language);
  }
  assert.equal(matchLocale(['zh-Hans'], 'zh-TW'), undefined);
});

test('a tag that names a Chinese region stands for its script', async () => {
  const { matchLocale } = await loadModule('../src/i18n.ts');
  for (const [available, language, tag] of [
    [['en', 'zh-CN'], 'zh-Hans', 'zh-CN'],
    [['en', 'zh-CN'], 'zh', 'zh-CN'],
    [['en', 'zh-CN'], 'zh-SG', 'zh-CN'],
    [['en', 'zh-TW'], 'zh-Hant', 'zh-TW'],
    [['en', 'zh-TW'], 'zh-HK', 'zh-TW'],
    [['en', 'zh-HK'], 'zh-Hant-TW', 'zh-HK'],
    [['en', 'zh-Hans-CN'], 'zh-Hans', 'zh-Hans-CN'],
    [['en', 'zh-CN', 'zh-TW'], 'zh-Hant', 'zh-TW'],
    [['en', 'zh-Hant', 'zh-TW'], 'zh-TW', 'zh-TW'],
    [['en', 'zh-TW', 'zh-Hant'], 'zh-HK', 'zh-Hant'],
    [['en', 'zh-CN', 'zh-Hans'], 'zh-Hans', 'zh-Hans'],
    [['en', 'zh-CN'], 'zh-TW', undefined],
    [['en', 'zh-CN'], 'zh-Hant', undefined],
    [['en', 'zh-TW'], 'zh-Hans', undefined],
    // Without a region a tag stands for Chinese of either script.
    [['en', 'zh'], 'zh-Hant', 'zh'],
    [['en', 'zh'], 'zh-CN', 'zh'],
    // A plain "zh" comes after every tag that names the script.
    [['en', 'zh', 'zh-TW'], 'zh-Hant', 'zh-TW'],
    [['en', 'zh-TW', 'zh'], 'zh-Hant', 'zh-TW'],
    [['en', 'zh', 'zh-HK'], 'zh-TW', 'zh-HK'],
    [['en', 'zh', 'zh-Hant-TW'], 'zh-Hant', 'zh-Hant-TW'],
    [['en', 'zh', 'zh-CN'], 'zh-Hans', 'zh-CN'],
    [['en', 'zh', 'zh-TW'], 'zh-Hans', 'zh'],
    [['en', 'zh', 'zh-CN'], 'zh-Hant', 'zh'],
    [['en', 'zh-TW', 'zh'], 'zh', 'zh'],
  ]) {
    assert.equal(
      matchLocale(available, language),
      tag,
      `${language} of ${available}`
    );
  }
});

test('texts fall back to the first language, then to the key', async () => {
  const { Translations, parseMessages } = await loadModule('../src/i18n.ts');
  const files = {
    en: JSON.stringify({ hello: 'Hello {{name}}', only: 'English only' }),
    fa: JSON.stringify({ hello: 'سلام {{ name }}', empty: '', n: 1 }),
  };
  const read = [];
  const texts = new Translations(
    { en: 'en.json', fa: 'fa.json', de: 'de.json' },
    async path => {
      read.push(path);
      const file = files[path.slice(0, 2)];
      assert(file, 'Missing file');
      return file;
    }
  );
  let changes = 0;
  texts.onDidChange(() => changes++);
  await texts.use('fa-IR');
  assert.deepEqual(read, ['en.json', 'fa.json']);
  assert.equal(texts.t('hello', { name: 'Ada' }), 'سلام Ada');
  assert.equal(texts.t('hello'), 'سلام {{ name }}');
  assert.equal(texts.t('only'), 'English only');
  assert.equal(texts.t('none'), 'none');
  assert.equal(texts.resolve('%only%'), 'English only');
  assert.equal(texts.resolve('%none%'), '%none%');
  assert.equal(texts.resolve('50% off %only%'), '50% off %only%');
  // A file that cannot be read leaves the fallback, and is tried again.
  assert(await texts.use('de'));
  assert.equal(texts.t('hello', { name: 'Ada' }), 'Hello Ada');
  await texts.use('de');
  assert.equal(read.filter(path => path === 'de.json').length, 2);
  assert(await texts.use('fa'));
  assert(!(await texts.use('fa')));
  assert.equal(read.filter(path => path === 'fa.json').length, 1);
  assert(changes >= 2);
  // The last change of language counts, whichever file arrives first.
  await Promise.all([texts.use('de'), texts.use('fa')]);
  assert.equal(texts.t('hello', { name: 'A' }), 'سلام A');
  for (const bad of ['[]', '"text"', '{', 'null']) {
    assert.throws(() => parseMessages(bad));
  }
});

test('names, titles and settings follow the language of the app', async t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  document.documentElement.lang = 'fa';
  const device = createDevice(root, {
    BUILD_CONFIG: {},
    window,
    document,
    navigator: { language: 'en-US', userAgent: '' },
    MutationObserver: window.MutationObserver,
  });
  const locale = texts => JSON.stringify(texts);
  const changes = {
    name: '%name%',
    description: '%about%',
    changelog: [{ version: '1.0.0', notes: '%notes%' }],
    locales: { en: 'en.json', fa: 'fa.json' },
    contributes: {
      commands: [
        {
          id: 'texts.hello',
          title: '%hello%',
          editor: { surfaces: ['slash'], aliases: ['%alias%', 'plain'] },
        },
      ],
      slots: [{ id: 'texts.side', slot: 'doc.sidebar', title: '%side%' }],
      views: [{ id: 'texts.view', title: '%view%', location: 'sidebar' }],
      settings: { $ref: 'settings.json' },
    },
  };
  const assets = {
    'en.json': locale({
      name: 'Greeter',
      about: 'Says hello',
      notes: 'First',
      hello: 'Say hello',
      alias: 'greet',
      side: 'Greetings',
      view: 'All greetings',
      tone: 'Tone',
      warm: 'Warm',
    }),
    // A right-to-left override would reorder the text of the host around it.
    'fa.json': locale({
      name: '\u202eسلام‌گو\u2066',
      hello: 'سلام کن',
      alias: 'سلام',
      side: 'درودها',
      tone: 'لحن',
      warm: 'گرم',
    }),
    'settings.json': locale({
      type: 'object',
      properties: {
        tone: {
          type: 'string',
          title: '%tone%',
          enum: ['%warm%'],
          enumNames: ['%warm%'],
          default: '%warm%',
        },
      },
    }),
  };
  device.release(id, '1.0.0', changes, assets);
  const first = (await device.start()).host;
  await first.enable(id, true);
  const { host } = await device.start();
  const entry = host.entries.get(id);
  assert.equal(entry.status, 'configured');
  const shown = () => {
    const { manifest } = host.entries.get(id);
    const [command] = manifest.contributes.commands;
    return [
      manifest.name,
      manifest.description,
      manifest.changelog[0].notes,
      command.title,
      command.editor.aliases,
      ...host.views.listPanels().map(panel => panel.title),
    ];
  };
  const persian = [
    'سلام‌گو',
    // Missing in Persian, so the first language answers.
    'Says hello',
    'First',
    'سلام کن',
    ['سلام', 'plain'],
    'درودها',
    'All greetings',
  ];
  assert.deepEqual(shown(), persian);
  const revision = host.revision;
  document.documentElement.lang = 'en';
  await wait(() => host.revision > revision);
  assert.deepEqual(shown(), [
    'Greeter',
    'Says hello',
    'First',
    'Say hello',
    ['greet', 'plain'],
    'Greetings',
    'All greetings',
  ]);
  document.documentElement.lang = 'fa';
  await wait(() => host.entries.get(id).manifest.name === 'سلام‌گو');
  assert.deepEqual(shown(), persian);

  // What the plugin stores stays as written; only what is read changes.
  const { localiseSchema } = await loadModule('../src/i18n.ts');
  const { tone } = localiseSchema(
    entry.source.schema,
    entry.source.translations
  ).properties;
  assert.deepEqual(tone, {
    type: 'string',
    title: 'لحن',
    enum: ['%warm%'],
    enumNames: ['گرم'],
    default: '%warm%',
  });
  assert.equal(entry.source.schema.properties.tone.title, '%tone%');

  // A start without the server still has every language.
  device.respond = () => new Response(null, { status: 503 });
  const offline = (await device.start()).host;
  assert.equal(offline.entries.get(id).manifest.name, 'سلام‌گو');
});

test('ctx.i18n stops reporting when the plugin stops', async () => {
  const { Translations, i18nAPI } = await loadModule('../src/i18n.ts');
  const { Lifetime } = await loadModule('../src/lifetime.ts');
  const lifetime = new Lifetime();
  const texts = new Translations({ en: 'en', fa: 'fa' }, async path =>
    JSON.stringify({ a: path })
  );
  await texts.use('en');
  const i18n = i18nAPI(texts, lifetime);
  let changes = 0;
  i18n.onDidChange(() => changes++);
  await texts.use('fa');
  assert.deepEqual([i18n.locale, i18n.t('a'), changes], ['fa', 'fa', 1]);
  lifetime.dispose();
  await texts.use('en');
  assert.equal(changes, 1);
});

test('a language listener that subscribes again hears each change once', async () => {
  const { Translations } = await loadModule('../src/i18n.ts');
  const texts = new Translations({ en: 'en', fa: 'fa' }, async () => '{}');
  let draws = 0;
  let second = 0;
  let subscription;
  let other;
  // A view that draws again, releasing its old listener first.
  const draw = () => {
    // Stops a delivery that would never end.
    if (++draws > 50) {
      return;
    }
    subscription?.dispose();
    subscription = texts.onDidChange(draw);
    // What an earlier listener releases is not called any more.
    other?.dispose();
    other = texts.onDidChange(() => second++);
  };
  draw();
  await texts.use('en');
  await texts.use('fa');
  assert.deepEqual([draws, second], [3, 0]);
});

test('a slow language file does not hold startup, and its texts still arrive', async t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  document.documentElement.lang = 'fa';
  const device = createDevice(root, {
    BUILD_CONFIG: {},
    window,
    document,
    navigator: { language: 'fa', userAgent: '' },
    MutationObserver: window.MutationObserver,
  });
  const files = {
    'en.json': JSON.stringify({ name: 'Greeter' }),
    'fa.json': JSON.stringify({ name: 'سلام‌گو' }),
  };
  device.release(
    id,
    '1.0.0',
    { name: '%name%', locales: { en: 'en.json', fa: 'fa.json' } },
    files
  );
  // The server answers for each language file and then sends nothing.
  const held = [];
  device.respond = url => {
    const file = Object.keys(files).find(name =>
      new URL(url).pathname.endsWith('/' + name)
    );
    return (
      file &&
      new Response(
        new ReadableStream({
          start(controller) {
            held.push(() => {
              controller.enqueue(new TextEncoder().encode(files[file]));
              controller.close();
            });
          },
        })
      )
    );
  };
  const open = await device.open();
  const started = performance.now();
  const { host } = await open();
  const took = performance.now() - started;
  // The limit of the manifest, once for both files, not the longer one of a
  // download.
  assert(took < 4_800, `startup took ${Math.round(took)} ms`);
  assert.equal(held.length, 2);
  const revision = host.revision;
  for (const release of held) {
    release();
  }
  await wait(() => host.entries.get(id).manifest.name === 'سلام‌گو');
  await wait(() => host.revision > revision);
});

test('a slow fallback file does not hold back the texts of the language', async t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  document.documentElement.lang = 'fa';
  const device = createDevice(root, {
    BUILD_CONFIG: {},
    window,
    document,
    navigator: { language: 'fa', userAgent: '' },
    MutationObserver: window.MutationObserver,
  });
  const files = {
    'en.json': JSON.stringify({ name: 'Greeter', about: 'Greets' }),
    'fa.json': JSON.stringify({ name: 'سلام‌گو' }),
    'de.json': JSON.stringify({ name: 'Grüßer' }),
  };
  device.release(
    id,
    '1.0.0',
    {
      name: '%name%',
      description: '%about%',
      locales: { en: 'en.json', fa: 'fa.json', de: 'de.json' },
    },
    files
  );
  // The fallback and the language in use answer only when released.
  const held = new Map();
  device.respond = url => {
    const file = ['en.json', 'fa.json'].find(name =>
      new URL(url).pathname.endsWith('/' + name)
    );
    return (
      file &&
      new Response(
        new ReadableStream({
          start(controller) {
            held.set(file, () => {
              controller.enqueue(new TextEncoder().encode(files[file]));
              controller.close();
            });
          },
        })
      )
    );
  };
  const open = await device.open();
  const { host } = await open();
  const { manifest } = host.entries.get(id);
  let revision = host.revision;
  held.get('fa.json')();
  await wait(() => manifest.name === 'سلام‌گو');
  await wait(() => host.revision > revision);
  revision = host.revision;
  document.documentElement.lang = 'de';
  await wait(() => manifest.name === 'Grüßer');
  await wait(() => host.revision > revision);
  // What the language lacks still waits for the fallback.
  assert.equal(manifest.description, '%about%');
  revision = host.revision;
  held.get('en.json')();
  await wait(() => manifest.description === 'Greets');
  await wait(() => host.revision > revision);
});

test('an installed plugin keeps every language for use offline', async t => {
  const window = new Window();
  t.after(() => window.close());
  const { document } = window;
  document.documentElement.lang = 'en';
  const device = createDevice(root, {
    BUILD_CONFIG: {},
    window,
    document,
    navigator: { language: 'en', userAgent: '' },
    MutationObserver: window.MutationObserver,
  });
  device.release(
    id,
    '1.0.0',
    { name: '%name%', locales: { en: 'en.json', fa: 'fa.json' } },
    {
      'en.json': JSON.stringify({ name: 'Greeter' }),
      'fa.json': JSON.stringify({ name: 'سلام‌گو' }),
    }
  );
  await (await device.start()).host.enable(id, true);
  await device.start();
  device.respond = () => new Response(null, { status: 503 });
  // The language is one that no start has used.
  document.documentElement.lang = 'fa';
  const { host } = await device.start();
  assert.equal(host.entries.get(id).manifest.name, 'سلام‌گو');
});

test('settings may be named like the words of a schema', async () => {
  const { Translations, localiseSchema } = await loadModule('../src/i18n.ts');
  const texts = new Translations({ en: 'en' }, async () =>
    JSON.stringify({ x: 'Text' })
  );
  await texts.use('en');
  const names = [
    'title',
    'description',
    'default',
    'enum',
    'const',
    'enumNames',
    'examples',
    'properties',
  ];
  const setting = text => ({ type: 'string', title: text, default: '%x%' });
  const settings = text =>
    Object.fromEntries(names.map(name => [name, setting(text)]));
  const schema = text => ({
    type: 'object',
    title: text,
    properties: {
      ...settings(text),
      group: { type: 'object', properties: settings(text) },
    },
    $defs: settings(text),
    // Values, which stay as written.
    examples: [{ title: '%x%' }],
  });
  assert.deepEqual(localiseSchema(schema('%x%'), texts), schema('Text'));
});
