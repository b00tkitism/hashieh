// Which files a document of plugins keeps. The Unused blobs screen and the sync
// server must agree about each case, or one of them deletes a file that the other
// calls used. Both tests read blob-cases.json, which `node test/blob-cases.mjs`
// writes. Give plugin_blob_refs.rs a case for every rule.
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Y } from './load-module.mjs';

const key = 'K'.repeat(43) + '=';
const digest = key.slice(0, -1);
const hex = 'Ab01'.repeat(16);
const short = 'my-file';
const held = 'ext:$blobs:card';
const records = 'ext:org.example:card';
const text = 'ext-text:org.example:body:card';

const block = (doc, id, flavour, props = {}) =>
  doc
    .getMap('blocks')
    .set(id, new Y.Map(Object.entries({ 'sys:flavour': flavour, ...props })));
const record = value => doc => doc.getMap(records).set('x', value());
const hold = (name, exists) => doc => {
  if (exists) {
    block(doc, 'card', 'org.example:card');
  }
  doc.getMap(held).set(name, {});
};
const write = change => doc => {
  const value = doc.getText(text);
  value.insert(0, 'word');
  change(value);
};
// A second device changes the text at the same time.
const together = (first, second) => doc => {
  write(value => value.format(0, 4, { link: key }))(doc);
  const copy = new Y.Doc();
  copy.clientID = 2;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  first(doc.getText(text));
  second(copy.getText(text));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy));
};

const kept = [
  ['held by a block', key, hold(`org.example$1:${key}`, true)],
  ['held before entries', key, hold(`org.example:${key}`, true)],
  ['held by an Undo step', key, hold(`org.example$1.2:${key}`, true)],
  ['held without a plugin', key, hold(`:${key}`, true)],
  ['own key held', short, hold(`org.example$1:${short}`, true)],
  ['own key with colons held', 'a:b:c', hold('org.example$1:a:b:c', true)],
  [
    'held by the workspace',
    short,
    doc => doc.getMap('plugin:$blobs').set(`org.example$1:${short}`, {}),
  ],
  ['value', key, record(() => key)],
  ['own key as a value', short, record(() => short)],
  ['value without padding', digest, record(() => digest)],
  ['hexadecimal value', hex, record(() => hex)],
  ['key in a URL', key, record(() => `/blobs/${key}?a=b`)],
  ['key after a key', key, record(() => 'a'.repeat(43) + '=' + key)],
  ['encoded key', key, record(() => encodeURIComponent(`/blobs/${key}`))],
  ['encoded key in small letters', key, record(() => `/${digest}%3d`)],
  [
    'key encoded twice',
    key,
    record(() => encodeURIComponent(encodeURIComponent(key))),
  ],
  ['key in JSON', key, record(() => JSON.stringify({ image: `a\n${key}` }))],
  ['hexadecimal key in a URL', hex, record(() => `/blobs/${hex}?a=b`)],
  ['encoded hexadecimal key', hex, record(() => `blobs%2F${hex}`)],
  ['hexadecimal key in JSON', hex, record(() => JSON.stringify(`\b${hex}`))],
  ['hexadecimal key before a digit', hex, record(() => `${hex}0`)],
  ['name of a record', key, doc => doc.getMap(records).set(`a/${key}`, null)],
  ['own key as a name', short, doc => doc.getMap(records).set(short, null)],
  ['list', key, record(() => ['a', [key]])],
  ['object', key, record(() => ({ a: { image: key } }))],
  ['name in an object', key, record(() => ({ a: { [key]: 1 } }))],
  ['bytes', key, record(() => new TextEncoder().encode(`a ${key}`))],
  ['map', key, record(() => new Y.Map([['image', key]]))],
  ['array', key, record(() => Y.Array.from(['a', [key]]))],
  ['text in a record', key, record(() => new Y.Text(`a ${key}`))],
  [
    'map in a text in a record',
    key,
    doc => {
      const value = new Y.Text('a');
      doc.getMap(records).set('x', value);
      value.insertEmbed(1, new Y.Map([['image', key]]));
    },
  ],
  ['XML text', key, record(() => new Y.XmlText(key))],
  [
    'link in an XML text',
    key,
    doc => {
      const value = new Y.XmlText('word');
      doc.getMap(records).set('x', value);
      value.format(0, 4, { link: key });
    },
  ],
  [
    'attribute of an XML element',
    key,
    doc => {
      const value = new Y.XmlElement('img');
      doc.getMap(records).set('x', value);
      value.setAttribute('src', key);
    },
  ],
  [
    'child of an XML element',
    key,
    doc => {
      const value = new Y.XmlElement('p');
      const child = new Y.XmlElement('img');
      doc.getMap(records).set('x', value);
      value.insert(0, [child]);
      child.setAttribute('src', key);
    },
  ],
  ['array as a root', key, doc => doc.getArray(records).push([key])],
  [
    'map in an array as a root',
    key,
    doc => doc.getArray(records).push([new Y.Map([['image', key]])]),
  ],
  ['text as a root', key, doc => doc.getText(records).insert(0, key)],
  ['plugin data', key, doc => doc.getMap('plugin:org.example').set('x', key)],
  ['settings', key, doc => doc.getMap('plugin-settings').set('x', key)],
  [
    'text typed in pieces',
    key,
    write(value => {
      value.insert(4, key.slice(0, 20));
      value.insert(0, '\u{1F600} ');
      value.insert(value.length, key.slice(20));
    }),
  ],
  ['own key as a text', short, doc => doc.getText(text).insert(0, short)],
  [
    'own key before a picture',
    short,
    doc => {
      doc.getText(text).insert(0, short);
      doc.getText(text).insertEmbed(short.length, { a: 1 });
    },
  ],
  [
    'own key after a picture',
    short,
    doc => {
      doc.getText(text).insert(0, 'a' + short);
      doc.getText(text).insertEmbed(1, { a: 1 });
    },
  ],
  [
    'key cut by a format',
    key,
    write(value => {
      value.insert(4, key);
      value.format(20, 5, { bold: true });
    }),
  ],
  [
    'key cut by a picture',
    key,
    write(value => {
      value.insert(4, key);
      value.insertEmbed(20, { a: 1 });
    }),
  ],
  [
    'bold hexadecimal key between digits',
    hex,
    write(value => {
      value.insert(4, 'aa');
      value.insert(5, hex, { bold: true });
    }),
  ],
  [
    'hexadecimal key after a picture',
    hex,
    write(value => {
      value.insert(4, 'abc');
      value.insertEmbed(7, { a: 1 });
      value.insert(8, `${hex}`);
    }),
  ],
  [
    'link',
    key,
    write(value => value.format(0, 4, { link: { href: `/blobs/${key}` } })),
  ],
  ['format', key, write(value => value.format(0, 4, { [key]: true }))],
  [
    'link that two people change',
    key,
    together(
      value => value.format(0, 4, { link: 'a' }),
      value => value.format(1, 2, { link: 'b' })
    ),
  ],
  ['picture', key, write(value => value.insertEmbed(2, { image: key }))],
  [
    'map in a text',
    key,
    write(value => value.insertEmbed(2, new Y.Map([['image', key]]))),
  ],
  [
    'text of a deleted block',
    key,
    doc => {
      block(doc, 'other', 'affine:note');
      doc.getText(text).insert(0, key);
    },
  ],
  [
    'property of a block',
    key,
    doc => block(doc, 'card', 'org.example:card', { 'prop:image': key }),
  ],
  [
    'picture in a database',
    key,
    doc => {
      const cell = new Y.Map([
        ['columnId', 'pictures'],
        ['value', key],
      ]);
      const row = new Y.Map([['pictures', cell]]);
      block(doc, 'table', 'affine:database', {
        'prop:cells': new Y.Map([['row', row]]),
      });
    },
  ],
];

const unused = [
  ['held by a deleted block', key, hold(`org.example$1:${key}`, false)],
  ['held under a name without a colon', key, hold(key, true)],
  ['part of a key', key, record(() => key.slice(1))],
  ['part of a hexadecimal key', hex, record(() => `${hex.slice(1)}x`)],
  [
    'words before an equals sign',
    'words '.repeat(8).slice(0, 43) + '=',
    record(() => 'words '.repeat(20).slice(0, 97) + '= 1'),
  ],
  ['own key in a sentence', short, record(() => `see ${short}`)],
  [
    'deleted text',
    key,
    write(value => {
      value.insert(4, key);
      value.delete(4, key.length);
    }),
  ],
  [
    'deleted record',
    key,
    doc => {
      doc.getMap(records).set('x', key);
      doc.getMap(records).delete('x');
    },
  ],
  [
    'property of a paragraph',
    key,
    doc => block(doc, 'text', 'affine:paragraph', { 'prop:note': key }),
  ],
  ['data that no plugin has', key, doc => doc.getMap('other').set('x', key)],
];

export const blobCases = () =>
  [
    ...kept.map(entry => [true, ...entry]),
    ...unused.map(entry => [false, ...entry]),
  ].map(([kept, name, key, build]) => {
    const doc = new Y.Doc();
    // The same bytes each time.
    doc.clientID = 1;
    build(doc);
    const update = Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
    // `own` are the keys from before AFFiNE required a SHA-256.
    return { name, key, kept, own: key.length < 43, update };
  });

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(
    new URL('blob-cases.json', import.meta.url),
    JSON.stringify(blobCases(), null, 2) + '\n'
  );
}
