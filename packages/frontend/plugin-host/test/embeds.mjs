// Links and files that a plugin shows inside AFFiNE's own blocks.
//   node test/embeds.mjs [--webkit]
import assert from 'node:assert/strict';

import { caret, check, finish, runTask, settle } from './custom-page.mjs';

/** Start the plugin with these embeds and viewers. */
const register = page =>
  page.evaluate(() => {
    window.views = [];
    window.registerMore = api => {
      api.registerEmbed({
        name: 'design',
        match: url => new URL(url).hostname === 'design.example.org',
        src: url => window.source?.(url) ?? url.replace('/file/', '/embed/'),
        allow: ['fullscreen'],
        height: 300,
      });
      api.registerFileViewer({
        name: 'table',
        mimeTypes: ['text/csv'],
        extensions: ['tsv'],
        maxBytes: 100,
        mount(el, props) {
          if (window.broken) {
            throw new Error('Broken viewer');
          }
          views.push({ ...props });
          el.innerHTML = '<table class="sheet"><td></td></table>';
          props.file.text().then(text => {
            if (!props.signal.aborted) {
              el.querySelector('td').textContent = text;
            }
          });
          return {
            dispose() {},
            // A viewer can take a new name in place.
            ...(window.updates && { update: next => void updates.push(next) }),
          };
        },
      });
    };
  });
const openLine = page =>
  runTask(page, () =>
    openNote({
      fill: (store, note) => {
        window.line = store.addBlock(
          'affine:paragraph',
          { text: new YText('line') },
          note
        );
      },
    })
  );
const frame = page =>
  page.evaluate(() => {
    const el = document.querySelector('affine-embed-iframe-block iframe');
    return (
      el && {
        src: el.src,
        sandbox: el.getAttribute('sandbox'),
        allow: el.allow,
        height: el.getAttribute('height'),
      }
    );
  });
const embed = (page, url) =>
  page.evaluate(
    url => store.addBlock('affine:embed-iframe', { url }, window.note),
    url
  );
/** Changes if anything is written, even the same value again. */
const stateOf = page =>
  page.evaluate(() => [
    Y.encodeStateVector(store.spaceDoc).join(),
    JSON.stringify(store.spaceDoc.getMap('blocks')),
  ]);

await check(
  'a matching link is embedded, in a frame that the host controls',
  async page => {
    await register(page);
    await runTask(page, () => start());
    await openLine(page);
    await embed(page, 'https://design.example.org/file/1');
    await page.locator('affine-embed-iframe-block iframe').waitFor();
    assert.deepEqual(await frame(page), {
      src: 'https://design.example.org/embed/1',
      sandbox:
        'allow-scripts allow-same-origin allow-forms allow-popups allow-presentation',
      allow: 'fullscreen',
      height: '300',
    });
    // Another site is not the plugin's.
    assert.equal(
      await page.evaluate(() =>
        [...store.provider.getAll({ identifierName: 'EmbedIframeConfig' })]
          .filter(([, config]) =>
            config.match('https://other.example.org/file')
          )
          .map(([name]) => name)
          .join()
      ),
      'generic'
    );
    // Without the plugin, AFFiNE's own card for links is back.
    const before = await stateOf(page);
    await runTask(page, async () => {
      const update = stateOf();
      await start(false);
      await openNote({ update });
    });
    await page.locator('affine-embed-iframe-block iframe').waitFor();
    assert.equal((await frame(page)).sandbox, 'allow-scripts');
    assert.deepEqual(await stateOf(page), before);
  }
);

await check('a frame never shows an unsafe address', async page => {
  await register(page);
  for (const address of [
    'http://design.example.org/embed',
    'https://localhost/embed',
    'https://127.0.0.1/embed',
    'https://[::1]/embed',
    'https://nas.local/embed',
    'https://app.affine.pro/workspace',
    'https://user:word@design.example.org/embed',
    'javascript:alert(1)',
    'data:text/html,hello',
    'not an address',
    7,
  ]) {
    await runTask(
      page,
      address => {
        window.source = () => address;
        return start();
      },
      address
    );
    await openLine(page);
    await embed(page, 'https://design.example.org/file/1');
    await page.locator('embed-iframe-error-card').waitFor();
    assert.equal(await frame(page), null, String(address));
  }
});

await check(
  'an embed whose callback throws is reported, and others work',
  async page => {
    await register(page);
    await runTask(page, () => {
      window.source = () => {
        throw new Error('Broken source');
      };
      return start();
    });
    await openLine(page);
    await embed(page, 'https://design.example.org/file/1');
    await page.locator('embed-iframe-error-card').waitFor();
    assert(
      await page.evaluate(() =>
        entry.problems.records.some(({ error }) => /Broken source/.test(error))
      )
    );
  }
);

const attach = (page, name, type, text) =>
  runTask(
    page,
    async ([name, type, text]) => {
      const blob = new Blob([text], { type });
      const sourceId = await store.blobSync.set(blob);
      return store.addBlock(
        'affine:attachment',
        { name, type, size: blob.size, sourceId, style: 'horizontalThin' },
        window.note
      );
    },
    [name, type, text]
  );
const canShow = (page, id) =>
  page.evaluate(id => std.view.getBlock(id).embedded(), id);

await check(
  'Z12 an exact type wins before suffixes regardless of install order',
  async page => {
    for (const reverse of [false, true]) {
      await runTask(
        page,
        reverse => {
          window.picked = [];
          const viewer = (id, match) => ({
            id: 'org.example.' + id,
            configure: api =>
              api.registerFileViewer({
                name: 'data',
                maxBytes: 120,
                ...match,
                mount(el, props) {
                  picked.push({ id, signal: props.signal });
                  el.textContent = id;
                  return { dispose() {} };
                },
              }),
          });
          const declarations = [
            viewer('suffix', { extensions: ['dat'] }),
            viewer('format', { mimeTypes: ['application/x-synthetic'] }),
            viewer('second', { mimeTypes: ['application/x-synthetic'] }),
            viewer('specific', { extensions: ['long.dat'] }),
          ];
          window.extraViewers = reverse ? declarations.reverse() : declarations;
          return start();
        },
        reverse
      );
      await openLine(page);
      const show = async (type, expected) => {
        const count = await page.evaluate(() => picked.length);
        const file = await attach(page, 'a.long.DAT', type, 'value');
        await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, file);
        assert.equal(await canShow(page, file), true);
        await page.evaluate(id => std.view.getBlock(id).convertTo(), file);
        await page.waitForFunction(n => picked.length > n, count);
        assert.equal(await page.evaluate(() => picked.at(-1).id), expected);
        return file;
      };
      const original = await show('application/x-synthetic', 'format');
      await show('application/octet-stream', 'specific');
      await page.evaluate(() => {
        host.grants.set(
          host.entries.get('org.example.format'),
          ['notes.read'],
          false
        );
      });
      assert.equal(await page.evaluate(() => picked[0].signal.aborted), true);
      assert.equal(await page.evaluate(() => picked[1].signal.aborted), false);
      // An explicit retry uses the same block and bytes with the next eligible viewer.
      const count = await page.evaluate(() => picked.length);
      await page.evaluate(id => std.view.getBlock(id).reload(), original);
      await page.waitForFunction(n => picked.length > n, count);
      assert.equal(await page.evaluate(() => picked.at(-1).id), 'second');
      assert.equal(await page.evaluate(() => picked[1].signal.aborted), false);
      await show('application/x-synthetic', 'second');
      // Regrant before starting the next host. Decisions survive a restart.
      await page.evaluate(() =>
        host.grants.set(
          host.entries.get('org.example.format'),
          ['notes.read'],
          true
        )
      );
    }
  }
);

await check(
  'Z12 a filename cannot override a native type or supply a missing read grant',
  async page => {
    await runTask(page, () => {
      window.picked = [];
      const register = (id, capabilities) => ({
        id: 'org.example.' + id,
        capabilities,
        configure: api =>
          api.registerFileViewer({
            name: 'untrusted',
            extensions: [id],
            maxBytes: 100,
            mount() {
              picked.push(id);
              return { dispose() {} };
            },
          }),
      });
      window.extraViewers = [
        register('custom', []),
        register('also', ['notes.read']),
      ];
      return start();
    });
    await openLine(page);
    const hidden = await attach(
      page,
      'ignored.custom',
      'application/octet-stream',
      '1'
    );
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, hidden);
    assert.equal(await canShow(page, hidden), false);
    const image = await attach(page, 'photo.also', 'image/png', '1');
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, image);
    await page.evaluate(
      id => store.updateBlock(store.getModelById(id), { embed: true }),
      image
    );
    await settle(page);
    assert.deepEqual(await page.evaluate(() => picked), []);
  }
);

await check(
  'Z12 a connected viewer waits for a positive document decision',
  async page => {
    await register(page);
    await runTask(page, () => start());
    await openLine(page);
    const id = await attach(page, 'checked.csv', 'text/csv', 'later');
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, id);
    await page.evaluate(id => {
      host.binding.workspace.flavour = 'cloud';
      host.binding.access = {
        known: () => ({ read: 'unknown', write: 'unknown' }),
        watch: () => () => {},
      };
      host.binding.organisation = () => ({
        local: false,
        people: { me: () => ({ id: 'one' }) },
        access: { watchAccount: () => () => {} },
      });
      host.binding.docReadPermission = (_workspace, docId) =>
        new Promise(resolve => {
          if (docId !== doc.id) throw new Error('Wrong source');
          window.resolveRead = resolve;
        });
      std.view.getBlock(id).convertTo();
    }, id);
    await page.waitForFunction(() => window.resolveRead || views.length);
    assert.equal(await page.evaluate(() => views.length), 0);
    await page.evaluate(() => window.resolveRead(false));
    await settle(page);
    assert.equal(await page.evaluate(() => views.length), 0);
    await page.evaluate(id => {
      host.binding.docReadPermission = async () => true;
      std.view.getBlock(id).reload();
    }, id);
    await page.waitForFunction(() => views.length === 1);
    await page.evaluate(() => {
      host.binding.access.known = () => ({ read: 'denied', write: 'denied' });
      host.binding.accessChanged.emit();
    });
    assert.equal(await page.evaluate(() => views[0].signal.aborted), true);
  }
);

await check(
  'Z12 access ending while the viewer waits for the blob cancels delivery',
  async page => {
    await register(page);
    await runTask(page, () => start());
    await openLine(page);
    const id = await attach(page, 'late.csv', 'text/csv', 'later');
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, id);
    await page.evaluate(id => {
      const sync = store.blobSync;
      const original = sync.get.bind(sync);
      const wait = new Promise(resolve => {
        window.finishRead = resolve;
      });
      sync.get = async source => {
        const file = await original(source);
        window.reading = true;
        await wait;
        return file;
      };
      std.view.getBlock(id).convertTo();
    }, id);
    await page.waitForFunction(() => window.reading);
    await page.evaluate(() => {
      host.grants.set(entry, ['notes.read'], false);
      window.finishRead();
    });
    await settle(page);
    assert.equal(await page.evaluate(() => views.length), 0);
    assert.equal(await canShow(page, id), false);
  }
);

await check('an attached file opens in the viewer of a plugin', async page => {
  await register(page);
  await runTask(page, () => start());
  await openLine(page);
  const file = await attach(page, 'a.csv', 'text/csv', '1,2');
  await page.locator('.affine-attachment-card').waitFor();
  assert.equal(await page.locator('.sheet').count(), 0);
  await settle(page);
  assert.equal(await canShow(page, file), true);
  await page.evaluate(id => std.view.getBlock(id).convertTo(), file);
  await page.locator('.sheet td', { hasText: '1,2' }).waitFor();
  assert.deepEqual(
    await page.evaluate(() =>
      views.map(({ name, file, docId, blockId, signal }) => [
        name,
        file.type,
        docId === doc.id,
        blockId,
        signal.aborted,
      ])
    ),
    [['a.csv', 'text/csv', true, file, false]]
  );
  // Someone renames it. A view without an update starts over.
  const rename = name =>
    page.evaluate(
      ([id, name]) => store.updateBlock(store.getModelById(id), { name }),
      [file, name]
    );
  await rename('b.csv');
  await page.waitForFunction(() => views.at(-1).name === 'b.csv');
  await page.evaluate(() => (window.updates = []));
  await rename('c.csv');
  await page.waitForFunction(() => views.at(-1).name === 'c.csv');
  await rename('d.csv');
  await page.waitForFunction(() => updates.length);
  assert.deepEqual(
    await page.evaluate(() => [views.length, updates.map(({ name }) => name)]),
    [3, ['d.csv']]
  );
  // Someone replaces the file.
  await runTask(
    page,
    async id => {
      const blob = new Blob(['3,4'], { type: 'text/csv' });
      const sourceId = await store.blobSync.set(blob);
      store.updateBlock(store.getModelById(id), { sourceId, size: blob.size });
    },
    file
  );
  await page.locator('.sheet td', { hasText: '3,4' }).waitFor();
  assert.equal(await page.evaluate(() => views.at(-2).signal.aborted), true);

  // Without the plugin, the card is back.
  const before = await stateOf(page);
  await runTask(page, async () => {
    const { signal } = views.at(-1);
    entry.lifetime.dispose();
    window.ended = signal.aborted;
    const update = stateOf();
    await start(false);
    await openNote({ update });
  });
  assert.equal(await page.evaluate(() => ended), true);
  await page.locator('.affine-attachment-card').waitFor();
  assert.equal(await page.locator('.sheet').count(), 0);
  assert.deepEqual(await stateOf(page), before);
});

await check('a viewer takes only its types and sizes', async page => {
  await register(page);
  await runTask(page, () => start());
  await openLine(page);
  const shows = async (...file) => {
    const id = await attach(page, ...file);
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, id);
    return canShow(page, id);
  };
  assert.equal(await shows('b.TSV', 'application/octet-stream', '1'), true);
  assert.equal(await shows('c.bin', 'application/octet-stream', '1'), false);
  assert.equal(await shows('d.csv', 'text/csv', '1'.repeat(101)), false);
  // The size in the note can be wrong.
  const file = await attach(page, 'e.csv', 'text/csv', '1'.repeat(101));
  await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, file);
  await page.evaluate(id => {
    store.updateBlock(store.getModelById(id), { size: 1, embed: true });
  }, file);
  await page
    .locator('.affine-attachment-embed-container', { hasText: 'e.csv' })
    .waitFor();
  assert.equal(await page.evaluate(() => views.length), 0);
});

await check(
  'a viewer that fails shows the name and can be tried again',
  async page => {
    await register(page);
    await runTask(page, () => {
      window.broken = true;
      return start();
    });
    await openLine(page);
    const file = await attach(page, 'a.csv', 'text/csv', '1,2');
    await page.waitForFunction(id => std.view.getBlock(id)?.blobUrl, file);
    await page.evaluate(id => std.view.getBlock(id).convertTo(), file);
    const retry = page.locator('.affine-ext-retry');
    await retry.waitFor();
    assert.match(
      await page.locator('affine-attachment affine-ext-mount').innerText(),
      /^a\.csv/
    );
    await page.evaluate(() => (window.broken = false));
    await retry.click();
    await page.locator('.sheet td', { hasText: '1,2' }).waitFor();
  }
);

await check('a pasted link becomes an embed with the toolbar', async page => {
  await register(page);
  await runTask(page, () => start());
  await openLine(page);
  await caret(page, 'line');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'https://design.example.org/file/2');
    document.activeElement.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      })
    );
  });
  await page.locator('affine-link').hover();
  await page.getByLabel('Switch view').click();
  await page.locator('[aria-label="Embed view"]').click();
  await page.locator('affine-embed-iframe-block iframe').waitFor();
  assert.equal((await frame(page)).src, 'https://design.example.org/embed/2');
});

await finish();
