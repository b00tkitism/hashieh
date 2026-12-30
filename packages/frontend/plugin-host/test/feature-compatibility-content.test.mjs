import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';
import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';
import { card, custom, open } from './note-fixture.mjs';

test('a client without the required API can read the native paragraph and preserve unknown fields, records and neighboring edits until recovery', async t => {
  const author = await open(t);
  let customId;
  const text = 'Readable card · کارت';
  author.doc.transact(() => {
    customId = author.doc.insertCustomBlock(
      card(text, 'card', { count: 17, target: 'preserved' }),
      { after: author.find('one') }
    );
    author.doc.records(customId).set('draft', { version: 9 });
  });
  const expected = author.doc.customBlock(customId);
  const parent = author.doc.parent(customId);
  const update = Y.encodeStateAsUpdate(author.document.spaceDoc);

  // A fresh device with only native schemas. Run the existing independent
  // reader on that device, with the original extension unavailable.
  const peer = await openWorkspace(t, { modules: app.modules });
  const document = peer.workspace.docCollection.createDoc();
  document.load();
  Y.applyUpdate(document.spaceDoc, update);
  let imports = 0;
  const host = createHost(
    { modules: app.modules, unsupportedFeatures: new Set(['rich-tables']) },
    peer.host.constructor
  );
  host.binding.documents = app.documentServices();
  host.binding.permission = async () => true;
  host.binding.docPermission = async () => () => true;
  const required = {
    ...custom.manifest,
    sdkVersion: '1.1.0',
    requiredFeatures: ['rich-tables'],
  };
  await host.load([
    {
      ...fixture(id, required),
      async load() {
        imports++;
        return custom.plugin;
      },
    },
    fixture(
      dependencyId,
      { capabilities: ['workspace.write'] },
      { activate: ctx => ctx }
    ),
  ]);
  t.after(async () => {
    host.binding.set();
    await host.guard.leave();
  });
  await host.start();
  host.binding.set(peer.workspace, document.id);
  await assert.rejects(host.activate(id), { code: 'unavailable' });
  const reader = await host.activate(dependencyId);
  const read = await reader.docs.get(peer.ws, document.id);
  const paragraph = read.block(parent);
  assert.equal(paragraph.flavour, 'affine:paragraph');
  assert.equal(paragraph.text, text);
  assert.deepEqual(paragraph.children, [customId]);
  assert.equal(read.block(customId).custom, undefined);
  assert.equal(host.extensions.schemas.size, 0);

  const native = document.getStore({ id: 'without-extension' }).load();
  assert.equal(native.getBlock(parent).model.props.text.toString(), text);
  const before = document.spaceDoc.getMap('blocks').get(customId).toJSON();
  const neighbor = author.find('two');
  read.transact(() => read.setText(neighbor, 'Changed elsewhere'));
  assert.deepEqual(
    document.spaceDoc.getMap('blocks').get(customId).toJSON(),
    before
  );
  assert.equal(imports, 0);

  const recovered = await open(t, {
    from: Y.encodeStateAsUpdate(document.spaceDoc),
  });
  assert.equal(recovered.doc.block(neighbor).text, 'Changed elsewhere');
  assert.equal(recovered.doc.block(parent).text, text);
  assert.deepEqual(recovered.doc.customBlock(customId), expected);
  assert.deepEqual(recovered.doc.records(customId).entries(), {
    draft: { version: 9 },
  });
  assert.equal(imports, 0);
});
