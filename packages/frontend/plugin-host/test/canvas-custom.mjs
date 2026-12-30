// A plugin's own element on a real canvas, and what is left of it without the
// plugin.
//
//   node packages/frontend/plugin-host/test/canvas-custom.mjs [--webkit]
import assert from 'node:assert/strict';

import { check, finish, runTask, settle } from './custom-page.mjs';

const flavour = 'org.example.cards:uml';
const near = (actual, expected, what, within = 1) =>
  actual.forEach((value, i) =>
    assert(
      Math.abs(value - expected[i]) <= within,
      `${what}: ${actual}, expected ${expected}`
    )
  );

const setup = page =>
  page.evaluate(() => {
    window.moreFlavours = ['uml', 'fixed', 'round', 'typed'];
    window.mounts = 0;
    window.registerMore = api => {
      const mount = (el, props) => {
        mounts++;
        el.innerHTML =
          '<div class="uml" style="box-sizing:border-box;height:100%;border:2px solid red;background:rgb(0,0,255)"><b></b><button>press</button></div>';
        const show = next => {
          window.shown[next.id] = next;
          el.querySelector('b').textContent = next.props.name;
        };
        show(props);
        el.querySelector('button').onclick = () =>
          (window.pressed = (window.pressed ?? 0) + 1);
        return { update: show, dispose() {} };
      };
      const add = (name, canvas, more) =>
        api.registerBlock({
          flavour: `org.example.cards:${name}`,
          version: 1,
          defaults: { name: 'Class', rows: 1 },
          mount,
          canvas,
          ...more,
        });
      add('uml', { minSize: [80, 50] });
      add('fixed', { resize: 'none', connectable: false });
      add('round', {
        resize: 'aspect',
        renderStatic: ({ props, text }, [w, h]) =>
          `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${props.name === 'lime' ? 'lime' : 'red'}"/><title>${text}</title><script>window.hacked = true</script></svg>`,
      });
      add(
        'typed',
        {},
        {
          editableText: true,
          mount: (el, props) => {
            el.innerHTML =
              '<div style="height:100%;background:yellow"><div class="slot"></div></div>';
            return props.renderText(el.querySelector('.slot'));
          },
        }
      );
    };
  });
const open = async (page, options = {}) => {
  await runTask(
    page,
    async ({ withPlugin = true, ...options }) => {
      window.edgeless = async options => {
        await openNote({ mode: 'edgeless', ...options });
        host.binding.view = () => ({
          mode: 'edgeless',
          host: editor.host ?? editor.querySelector('editor-host'),
          switchMode() {},
        });
        host.binding.viewChanged.emit();
        window.gfx = document.querySelector('affine-edgeless-root').gfx;
        gfx.viewport.setViewport(1, [200, 150]);
        window.canvas = await window.ctx?.canvas.open();
      };
      window.edit = fn => {
        let result;
        doc.transact(() => (result = fn(doc)));
        return result;
      };
      window.uml = (more = {}) => ({
        kind: 'custom',
        flavour: 'org.example.cards:uml',
        props: { name: 'User', rows: 3 },
        text: 'Class User',
        bounds: [100, 100, 200, 120],
        ...more,
      });
      await start(withPlugin);
      await edgeless(options);
    },
    options
  );
  // The style sheets of BlockSuite are not in this bundle.
  await page.addStyleTag({
    content: `[data-testid="edgeless-note-container"] { height:100%; padding:24px; box-sizing:border-box }
      [data-testid="edgeless-note-clip-container"] { width:100%; height:100% }
      affine-paragraph { position:relative; display:block }`,
  });
  await settle(page);
};
const insert = (page, more) =>
  page.evaluate(
    more => (window.el = edit(doc => canvas.insertElement(doc, uml(more)))),
    more
  );
const client = (page, point) =>
  page.evaluate(([x, y]) => {
    const { left, top } = gfx.viewport.shell
      ? gfx.viewport.shell.getBoundingClientRect()
      : gfx.viewport;
    const [vx, vy] = gfx.viewport.toViewCoord(x, y);
    return [left + vx, top + vy];
  }, point);
const drag = async (page, from, to) => {
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...to, { steps: 6 });
  await page.mouse.up();
  await settle(page);
};

await check('an element of a plugin is one element', async page => {
  await setup(page);
  await open(page);
  const id = await insert(page);
  await settle(page);
  const read = () => page.evaluate(() => canvas.element(el));
  const first = await read();
  assert.deepEqual(first, {
    kind: 'custom',
    flavour,
    block: first.block,
    props: { name: 'User', rows: 3 },
    text: 'Class User',
    bounds: [100, 100, 200, 120],
    locked: false,
  });
  assert.deepEqual(await page.evaluate(() => canvas.elements('custom')), [id]);
  assert.equal(
    await page.evaluate(() => doc.customBlock(canvas.element(el).block).text),
    'Class User'
  );
  // The view fills it, without the margin of a note.
  const [x, y] = await client(page, [100, 100]);
  const box = await page.locator('.uml').boundingBox();
  near([box.x, box.y, box.width, box.height], [x, y, 200, 120], 'view');
  assert.equal(await page.locator('.uml b').textContent(), 'User');
  // Changes keep the view, and are one Undo step.
  await page.evaluate(() => {
    window.before = mounts;
    window.seen = [];
    canvas.onDidChangeElements(event => seen.push(event));
    edit(doc =>
      canvas.updateElement(doc, el, {
        kind: 'custom',
        props: { name: 'Admin' },
        text: 'Class Admin',
        bounds: [50, 60, 300, 90],
      })
    );
  });
  await settle(page);
  assert.equal(await page.locator('.uml b').textContent(), 'Admin');
  assert.equal(await page.evaluate(() => mounts - before), 0);
  assert.deepEqual(await page.evaluate(() => seen.map(e => e.changed)), [[id]]);
  const { props, text, bounds } = await read();
  assert.deepEqual(
    [props, text, bounds],
    [{ name: 'Admin', rows: 3 }, 'Class Admin', [50, 60, 300, 90]]
  );
  // Without the plugin, the line says the same.
  assert.equal(
    await page.evaluate(
      () => store.getParent(canvas.element(el).block).text + ''
    ),
    'Class Admin'
  );
  await page.evaluate(() => store.undo());
  assert.deepEqual(await read(), first);
  await page.evaluate(() => store.undo());
  assert.equal(await read(), undefined);
  await page.evaluate(() => store.redo());
  assert.deepEqual(await read(), first);
  // What makes no sense is refused.
  const refused = await page.evaluate(() =>
    [
      () => canvas.insertElement(doc, uml({ props: { nope: 1 } })),
      () => canvas.insertElement(doc, uml({ text: ' ' })),
      () =>
        canvas.insertElement(doc, uml({ flavour: 'org.example.cards:card' })),
      () =>
        canvas.updateElement(doc, el, {
          kind: 'custom',
          flavour: 'org.example.cards:round',
        }),
      () =>
        canvas.updateElement(doc, el, { kind: 'custom', props: { rows: '' } }),
    ].map(run => {
      try {
        edit(run);
      } catch (error) {
        return error.code;
      }
      return 'done';
    })
  );
  assert.deepEqual(
    refused,
    refused.map(() => 'invalid')
  );
  assert.deepEqual(await read(), first);
  await page.evaluate(() => edit(doc => canvas.removeElements(doc, [el])));
  assert.equal(await read(), undefined);
});

await check('it can be changed in the edit that made it', async page => {
  await setup(page);
  await open(page);
  const read = await page.evaluate(() => {
    const id = edit(doc => {
      const id = canvas.insertElement(doc, uml());
      canvas.updateElement(doc, id, {
        kind: 'custom',
        props: { name: 'Late' },
        text: 'Later',
        bounds: [0, 0, 90, 80],
      });
      return id;
    });
    const { props, text, bounds, block } = canvas.element(id);
    return [props.name, text, bounds, store.getParent(block).text + ''];
  });
  assert.deepEqual(read, ['Late', 'Later', [0, 0, 90, 80], 'Later']);
});

await check('the user moves, resizes and uses it', async page => {
  await setup(page);
  await open(page);
  await insert(page);
  await settle(page);
  const bounds = () => page.evaluate(() => canvas.element(el).bounds);
  const center = await client(page, [200, 180]);
  await page.mouse.click(...center);
  await settle(page);
  assert.deepEqual(await page.evaluate(() => canvas.selection()), [
    await page.evaluate(() => el),
  ]);
  const block = await page.evaluate(() => canvas.element(el).block);
  assert.deepEqual(
    await page.evaluate(
      block => [shown[block].selected, shown[block].onCanvas],
      block
    ),
    [true, true]
  );
  await drag(page, center, [center[0] + 40, center[1] + 30]);
  near(await bounds(), [140, 130, 200, 120], 'moved', 2);
  // The right bottom corner, also below the smallest size.
  const [x, y] = await bounds();
  const corner = await client(page, [x + 200, y + 120]);
  await drag(page, corner, [corner[0] + 60, corner[1] + 40]);
  near(await bounds(), [x, y, 260, 160], 'resized', 4);
  const box = await page.locator('.uml').boundingBox();
  near([box.width, box.height], (await bounds()).slice(2), 'view');
  // The editor joins what follows within half a second into one Undo step.
  await page.waitForTimeout(600);
  const next = await client(page, [
    (await bounds())[0] + (await bounds())[2],
    y + (await bounds())[3],
  ]);
  await drag(page, next, [next[0] - 250, next[1] - 150]);
  near((await bounds()).slice(2), [80, 50], 'smallest', 1);
  await page.evaluate(() => store.undo());
  near((await bounds()).slice(2), [260, 160], 'undone', 4);
  // The first click selects, the next one goes into the view.
  await page.evaluate(() => gfx.selection.clear());
  const button = await page.locator('.uml button').boundingBox();
  const at = [button.x + button.width / 2, button.y + button.height / 2];
  await page.mouse.click(...at);
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => window.pressed), undefined);
  await page.mouse.click(...at);
  await page.waitForTimeout(500);
  await page.mouse.click(...at);
  await settle(page);
  assert.equal(await page.evaluate(() => window.pressed), 1);
  assert.equal(await page.evaluate(() => canvas.element(el)?.kind), 'custom');
  // Nothing was typed around it, and Delete removes all of it.
  await page.evaluate(() =>
    gfx.selection.set({ elements: [el], editing: false })
  );
  await page.keyboard.press('Delete');
  await settle(page);
  assert.equal(await page.evaluate(() => canvas.element(el)), undefined);
  assert.equal(await page.locator('.uml').count(), 0);
});

await check('only its handles give it another size', async page => {
  await setup(page);
  await open(page);
  await insert(page);
  await settle(page);
  const click = async (x, y) => {
    await page.waitForTimeout(500);
    await page.mouse.click(...(await client(page, [x, y])));
  };
  const sizes = async () => {
    await page.waitForTimeout(500);
    const toolbar = page.locator('editor-toolbar');
    assert(await toolbar.locator('edgeless-note-style-panel').count());
    return toolbar
      .locator('[data-testid=auto-height], affine-size-dropdown-menu')
      .count();
  };
  await page.evaluate(() =>
    edit(doc =>
      canvas.insertElement(doc, {
        kind: 'note',
        text: 'Plain',
        bounds: [-150, 100, 200, 120],
      })
    )
  );
  await settle(page);
  await click(0, 104);
  assert.equal(await sizes(), 2, 'a note keeps both');
  await click(200, 190);
  assert.equal(await sizes(), 0);
  await page.keyboard.down('Shift');
  await click(0, 104);
  await page.keyboard.up('Shift');
  assert.equal(await page.evaluate(() => canvas.selection().length), 2);
  assert.equal(await sizes(), 0);
  // Someone without the plugin can still make the note follow its text.
  const bounds = () => page.evaluate(() => canvas.element(el).bounds);
  const view = async () => {
    const { width, height } = await page.locator('.uml').boundingBox();
    return [width, height];
  };
  await page.evaluate(() =>
    gfx.selection.set({ elements: [el], editing: false })
  );
  await page.evaluate(() => {
    const note = store.getBlock(el).model;
    store.updateBlock(note, () => (note.props.edgeless.collapse = false));
  });
  await settle(page);
  assert.deepEqual(await bounds(), [100, 100, 200, 120]);
  near(await view(), [200, 120], 'view');
  const corner = await client(page, [300, 220]);
  await drag(page, corner, [corner[0] + 60, corner[1] + 40]);
  near(await bounds(), [100, 100, 260, 160], 'resized', 4);
  near(await view(), (await bounds()).slice(2), 'view');
  await page.evaluate(() =>
    edit(doc =>
      canvas.updateElement(doc, el, {
        kind: 'custom',
        bounds: [100, 100, 150, 90],
      })
    )
  );
  await settle(page);
  assert.deepEqual(await bounds(), [100, 100, 150, 90]);
  near(await view(), [150, 90], 'view');
});

await check('aligning moves it and leaves its size', async page => {
  await setup(page);
  await open(page);
  await page.evaluate(() => {
    const add = input => edit(doc => canvas.insertElement(doc, input));
    const small = { bounds: [30, 0, 200, 50] };
    window.items = {
      free: add(uml(small)),
      fixed: add(
        uml({ flavour: 'org.example.cards:fixed', bounds: [0, 100, 100, 60] })
      ),
      note: add({ kind: 'note', text: 'Plain', bounds: [60, 200, 300, 100] }),
      shape: add({ kind: 'shape', shape: 'rect', bounds: [90, 350, 80, 40] }),
    };
    items.inner = add(uml({ bounds: [20, 420, 120, 60] }));
    items.group = add({ kind: 'group', children: [items.inner] });
    window.read = () =>
      Object.fromEntries(
        Object.entries(items).map(([key, id]) => [
          key,
          [
            ...canvas.element(id).bounds,
            store.getBlock(id)?.model.props.edgeless?.scale ?? 1,
          ],
        ])
      );
  });
  await settle(page);
  const read = () => page.evaluate(() => read());
  const align = async name => {
    await page.evaluate(() => {
      const { inner: _, ...elements } = items;
      gfx.selection.set({ elements: Object.values(elements), editing: false });
    });
    await page.waitForTimeout(500);
    const menu = page.locator(
      'editor-toolbar editor-menu-button[aria-label=alignment-menu]'
    );
    await menu.getByLabel('Align objects').first().click();
    await menu.getByLabel(name, { exact: true }).click();
    await settle(page);
  };
  const sizes = value =>
    Object.fromEntries(
      Object.entries(value).map(([key, bounds]) => [key, bounds.slice(2)])
    );
  const before = await read();
  for (const name of ['Align left', 'Auto arrange']) {
    await align(name);
    const after = await read();
    assert.deepEqual(sizes(after), sizes(before), name);
    if (name === 'Align left') {
      for (const [key, [x]] of Object.entries(after)) {
        assert.equal(x, 0, key);
      }
    }
  }
  await align('Resize & Align');
  const { note, shape, ...own } = sizes(await read());
  // Others get the same height, and a note its scale.
  assert.deepEqual(shape, [400, 200, 1]);
  assert.equal(note[1], 200);
  assert(note[2] > 1);
  const { note: _, shape: __, ...expected } = sizes(before);
  assert.deepEqual(own, expected);
});

await check('each kind has its own handles and ends', async page => {
  await setup(page);
  await open(page);
  await insert(page, { flavour: 'org.example.cards:round' });
  await settle(page);
  await page.mouse.click(...(await client(page, [200, 180])));
  await settle(page);
  const corner = await client(page, [300, 220]);
  await drag(page, corner, [corner[0] + 100, corner[1] + 10]);
  const [, , w, h] = await page.evaluate(() => canvas.element(el).bounds);
  assert(w > 205, String(w));
  near([w / h], [200 / 120], 'aspect', 0.02);
  await insert(page, {
    flavour: 'org.example.cards:fixed',
    bounds: [-100, -50, 100, 60],
  });
  await settle(page);
  await page.mouse.click(...(await client(page, [-50, -20])));
  await settle(page);
  const edge = await client(page, [0, 10]);
  await drag(page, edge, [edge[0] + 50, edge[1] + 50]);
  assert.deepEqual(
    await page.evaluate(() => canvas.element(el).bounds.slice(2)),
    [100, 60]
  );
  // A connector follows the one, and cannot be on the other.
  const result = await page.evaluate(async () => {
    const drawn = () => new Promise(resolve => setTimeout(resolve, 100));
    const [a, b] = edit(doc =>
      [500, 800].map(x =>
        canvas.insertElement(doc, uml({ bounds: [x, 0, 100, 60] }))
      )
    );
    const join = (a, b) =>
      edit(doc =>
        canvas.insertElement(doc, {
          kind: 'connector',
          source: { id: a },
          target: { id: b },
        })
      );
    const edge = join(a, b);
    const span = () => gfx.getElementById(edge).h;
    await drawn();
    const before = span();
    edit(doc =>
      canvas.updateElement(doc, b, {
        kind: 'custom',
        bounds: [800, 400, 100, 60],
      })
    );
    await drawn();
    const after = span();
    let code;
    try {
      join(a, el);
    } catch (error) {
      code = error.code;
    }
    return {
      code,
      before,
      after,
      can: gfx.getElementById(el).connectable,
    };
  });
  assert.equal(result.code, 'invalid');
  assert.equal(result.can, false);
  assert(result.after > 200 && result.before < 100, JSON.stringify(result));
});

await check('others, a restart and no plugin keep it', async page => {
  await setup(page);
  await open(page);
  await insert(page);
  await insert(page, { bounds: [100, 300, 120, 80], text: 'Second' });
  const first = await page.evaluate(() =>
    canvas.elements('custom').map(id => canvas.element(id))
  );
  // Two people change different things at the same time.
  await page.evaluate(() => {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, stateOf());
    const { block } = canvas.element(el);
    peer.getMap('blocks').get(block).set('prop:rows', 9);
    peer.getMap('blocks').get(el).set('prop:xywh', '[0,0,140,90]');
    edit(doc =>
      canvas.updateElement(doc, el, { kind: 'custom', props: { name: 'Mine' } })
    );
    Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(peer), 'peer');
  });
  const second = await page.evaluate(() => canvas.element(el));
  assert.deepEqual(second.props, { name: 'Mine', rows: 9 });
  assert.deepEqual(second.bounds, [0, 0, 140, 90]);
  // Open it again.
  const reopened = await runTask(page, async () => {
    window.saved = stateOf();
    await edgeless({ update: saved });
    return canvas.elements('custom').map(id => canvas.element(id));
  });
  assert.deepEqual(reopened, [first[0], second]);
  await page.locator('.uml').first().waitFor();
  // Without the plugin there is a note with the text, which stays whole.
  await runTask(page, async () => {
    await start(false);
    await edgeless({ update: saved });
  });
  await settle(page);
  assert.equal(await page.locator('.uml').count(), 0);
  const notes = page.locator('affine-edgeless-note');
  assert.match(await notes.nth(1).innerText(), /Class User/);
  assert.equal(await notes.count(), 3);
  await page.mouse.click(...(await client(page, [200, 180])));
  const at = await client(page, [200, 180]);
  await drag(page, at, [at[0] + 50, at[1]]);
  const after = await runTask(page, async () => {
    window.saved = stateOf();
    await start();
    await edgeless({ update: saved });
    return canvas.elements('custom').map(id => canvas.element(id));
  });
  near(after[0].bounds, [150, 100, 200, 120], 'moved without the plugin', 2);
  assert.deepEqual(after[0].props, first[0].props);
  assert.deepEqual(after[1], second);
  // More text makes it a note again, with the block in it.
  const kinds = await page.evaluate(async () => {
    const [id] = canvas.elements('custom');
    const extra = store.addBlock(
      'affine:paragraph',
      { text: new YText('x') },
      id
    );
    await new Promise(resolve => setTimeout(resolve, 200));
    const covers = () => !!document.querySelector('[data-ext-canvas]');
    const all = document.querySelectorAll('[data-ext-canvas]').length;
    const found = [canvas.element(id).kind, all];
    store.deleteBlock(store.getModelById(extra));
    await new Promise(resolve => setTimeout(resolve, 200));
    return [...found, canvas.element(id).kind, covers()];
  });
  assert.deepEqual(kinds, ['note', 1, 'custom', true]);
});

await check('a plugin that stops leaves its text at once', async page => {
  await setup(page);
  await open(page);
  await insert(page);
  await page.locator('.uml').waitFor();
  await page.evaluate(() => host.disable(entry));
  await settle(page);
  assert.equal(await page.locator('.uml').count(), 0);
  assert.match(
    await page.locator('affine-edgeless-note').nth(1).innerText(),
    /Class User/
  );
});

await check('a page does not show it, and a picture does', async page => {
  await setup(page);
  await open(page);
  await insert(page);
  await insert(page, {
    flavour: 'org.example.cards:round',
    props: { name: 'lime', rows: 1 },
    bounds: [400, 100, 100, 100],
  });
  await settle(page);
  const colors = await runTask(page, async () => {
    const [plain, own] = canvas.elements('custom');
    const picture = async options => {
      const blob = await canvas.render({ background: '#ffffff', ...options });
      // WebKit sends even blob URLs through the page's routes.
      const url = await new Promise(resolve => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(blob);
      });
      const image = new Image();
      image.src = url;
      await image.decode();
      const area = document.createElement('canvas');
      [area.width, area.height] = [image.width, image.height];
      const context = area.getContext('2d');
      context.drawImage(image, 0, 0);
      const at = (x, y) => [...context.getImageData(x, y, 1, 1).data];
      return [image.width, image.height, at(150, 100), at(350, 50)];
    };
    const bounds = [100, 100, 400, 120];
    const svg = await (
      await canvas.render({ ids: [own], bounds, format: 'svg' })
    ).text();
    return {
      png: await picture({ bounds }),
      one: await picture({ ids: [plain], bounds }),
      svg: await picture({ bounds, format: 'svg' }),
      direct: svg.includes('data:image/svg+xml'),
      hacked: window.hacked,
    };
  });
  const [blue, lime, white] = [
    [0, 0, 255, 255],
    [0, 255, 0, 255],
    [255, 255, 255, 255],
  ];
  assert.deepEqual(colors.png, [400, 120, blue, lime]);
  assert.deepEqual(colors.one, [400, 120, blue, white]);
  assert.deepEqual(colors.svg, [400, 120, blue, lime]);
  assert.equal(colors.direct, true);
  assert.equal(colors.hacked, undefined);
  await runTask(page, () => openNote({ update: stateOf(), mode: 'page' }));
  await settle(page);
  assert.equal(await page.locator('.uml').count(), 0);
});

await check('its text can be edited in place', async page => {
  await setup(page);
  await open(page);
  await insert(page, { flavour: 'org.example.cards:typed', text: 'Hello' });
  await settle(page);
  const [x, y] = await client(page, [100, 100]);
  const slot = page.locator('.slot');
  const box = await slot.boundingBox();
  near([box.x, box.y, box.width], [x, y, 200], 'slot');
  const at = [box.x + 100, box.y + box.height / 2];
  await page.mouse.click(...at);
  await page.waitForTimeout(500);
  await page.mouse.click(...at);
  await page.waitForTimeout(500);
  await page.keyboard.press('End');
  await page.keyboard.type(' there');
  await settle(page);
  assert.equal(
    await page.evaluate(() => canvas.element(el)?.text),
    'Hello there'
  );
});

await check(
  'a reviewed plan changes or removes it as one element',
  async page => {
    await setup(page);
    await open(page);
    const id = await insert(page);
    await settle(page);
    const { block } = await page.evaluate(() => canvas.element(el));
    const ask = (...operations) =>
      page.evaluate(async operations => {
        host.binding.docPermission = async () => () => true;
        window.review = undefined;
        const answer = ctx.ai.review({
          summary: 'Change it',
          documents: [{ docId: 'note', operations }],
        });
        const early = answer.then(
          ({ status }) => status,
          error => error.code
        );
        while (!window.review) {
          const next = new Promise(resolve => setTimeout(resolve, 10));
          const outcome = await Promise.race([early, next]);
          if (outcome) {
            return { outcome };
          }
        }
        await review.controls.confirm();
        return { outcome: await early, changes: review.preview.changes };
      }, operations);
    const expected = { flavour };
    const update = {
      type: 'canvas.update',
      id,
      expected: { kind: 'custom' },
      patch: {
        kind: 'custom',
        bounds: [100, 100, 300, 200],
        props: { name: 'Renamed' },
      },
    };
    const line = await page.evaluate(() => doc.block(el).children[0]);
    const retext = {
      type: 'text.replace',
      blockId: line,
      start: 0,
      expected: 'Class',
      replacement: 'Type',
    };
    const removal = { type: 'canvas.remove', id, expected: { kind: 'custom' } };
    for (const plan of [
      [retext, update],
      [
        {
          type: 'block.insert',
          at: { parent: id },
          blocks: [{ flavour: 'affine:paragraph', text: 'line' }],
        },
        update,
      ],
      [{ type: 'block.delete', blockId: block, expected }, update],
      [retext, removal],
      [{ type: 'block.delete', blockId: block, expected }, removal],
    ]) {
      assert.deepEqual(await ask(...plan), { outcome: 'invalid_request' });
    }
    assert.equal((await ask(update)).outcome, 'applied');
    await settle(page);
    const { bounds, props } = await page.evaluate(() => canvas.element(el));
    assert.deepEqual(bounds, [100, 100, 300, 200]);
    assert.equal(props.name, 'Renamed');
    const { outcome, changes } = await ask(removal);
    assert.equal(outcome, 'applied');
    assert.equal(changes.length, 1);
    assert.equal(changes[0].before.props.name, 'Renamed');
    assert.equal(await page.evaluate(() => canvas.element(el)), undefined);
  }
);

await finish();
