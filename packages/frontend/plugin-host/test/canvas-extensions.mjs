// Plugin tools, overlays, export and presentation on a real canvas.
//
//   node packages/frontend/plugin-host/test/canvas-extensions.mjs [--webkit]
import assert from 'node:assert/strict';

import { check, finish, isWebKit, settle } from './editor-page.mjs';

/** One canvas with a plugin, and `canvas` and `edit` in the page. */
const open = async (page, { readonly = false } = {}) => {
  // Chromium can collect a long page.evaluate promise and report navigation
  // (see custom-page.mjs). Keep this one on a handle in the original document
  // so a real navigation still invalidates the setup.
  const setup = await page.evaluateHandle(readonly => {
    const state = { done: false };
    state.opening = (async () => {
      addNote('a');
      activate('a', readonly);
      await start();
      const editor = await openEditor('a', 'left', 'edgeless');
      const { binding } = host;
      // As the detail page has it.
      binding.view = () => ({
        mode: 'edgeless',
        host: editor.host ?? editor.querySelector('editor-host'),
        switchMode() {},
      });
      binding.viewChanged.emit();
      window.editor = editor;
      window.canvas = await ctx.canvas.open();
      const doc = await ctx.docs.current();
      window.edit = fn => {
        let result;
        doc.transact(() => (result = fn(doc)));
        return result;
      };
      window.shape = (x, y, more) => ({
        kind: 'shape',
        shape: 'rect',
        bounds: [x, y, 100, 60],
        filled: true,
        ...more,
      });
      window.gfx = document.querySelector('affine-edgeless-root').gfx;
      canvas.setViewport([0, 0], 1);
      if (readonly) stores.a.readonly = true;
    })();
    state.opening.then(
      () => {
        state.done = true;
      },
      error => {
        state.error = error;
        state.done = true;
      }
    );
    return state;
  }, readonly);
  try {
    await page.waitForFunction(state => state.done, setup);
    await setup.evaluate(state => {
      if ('error' in state) throw state.error;
    });
  } finally {
    await setup.dispose();
  }
  await settle(page);
};
const client = (page, point) =>
  page.evaluate(point => canvas.toClient(point), point);
const register = (page, spec = {}) =>
  page.evaluate(spec => {
    window.events = [];
    window.tool = ctx.canvas.registerTool({
      id: 'pen',
      title: 'My pen',
      ...spec,
      onPointer: event => {
        const { phase, point, hit, pressure, pointerType, coalesced } = event;
        events.push({
          phase,
          point: point.map(Math.round),
          hit,
          pressure,
          pointerType,
          coalesced: coalesced.length,
          own: event.canvas === ctx.canvas.current(),
        });
        window.onPointer?.(event);
      },
      onActivate: () => events.push('on'),
      onDeactivate: () => events.push('off'),
    });
  }, spec);
const take = page => page.evaluate(() => events.splice(0));
const phases = events => events.map(event => event.phase ?? event);
const strip = events =>
  events.filter(event => !['hover', 'leave'].includes(event.phase));
const drag = async (page, from, to) => {
  await page.mouse.move(...(await client(page, from)));
  await page.mouse.down();
  await page.mouse.move(...(await client(page, to)), { steps: 4 });
};

await check('a tool draws from the toolbar, with one Undo step', async page => {
  await open(page);
  const button = page.getByTestId('extension-canvas-tools');
  assert.equal(await button.count(), 0);
  await register(page, { icon: 'M4 20L20 4' });
  await button.waitFor();
  assert.equal(await button.getAttribute('aria-label'), 'My pen');
  await button.click();
  assert.deepEqual(await take(page), ['on']);
  assert.equal(await page.evaluate(() => canvas.tool), 'pen');
  assert.equal(await button.getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => {
    const points = [];
    window.onPointer = event => {
      if (event.phase === 'down') points.length = 0;
      points.push(...event.coalesced.map(({ point }) => point));
      if (event.phase === 'up') {
        window.stroke = edit(doc =>
          canvas.insertElement(doc, { kind: 'brush', points })
        );
      }
    };
  });
  await drag(page, [-150, -100], [-50, -60]);
  await page.mouse.up();
  const events = strip(await take(page));
  assert.equal(events[0].phase, 'down');
  assert.deepEqual(events[0].point, [-150, -100]);
  assert.equal(events.at(-1).phase, 'up');
  assert.deepEqual(events.at(-1).point, [-50, -60]);
  assert(events.slice(1, -1).every(({ phase }) => phase === 'move'));
  assert(events.every(({ own, pointerType }) => own && pointerType));
  assert.equal(
    await page.evaluate(() => canvas.element(stroke)?.kind),
    'brush'
  );
  // The editor itself did nothing with the same pointer.
  assert.deepEqual(await page.evaluate(() => canvas.selection()), []);
  await page.evaluate(() => stores.a.undo());
  assert.equal(await page.evaluate(() => canvas.element(stroke)), undefined);
  // What is under the pointer.
  const id = await page.evaluate(() =>
    edit(doc => canvas.insertElement(doc, shape(0, -100)))
  );
  await page.mouse.click(...(await client(page, [50, -70])));
  assert.deepEqual(
    strip(await take(page)).map(({ phase, hit }) => [phase, hit]),
    [
      ['down', id],
      ['up', id],
    ]
  );
  await page.keyboard.press('Escape');
  assert.deepEqual(strip(await take(page)), ['off']);
  assert.equal(await page.evaluate(() => canvas.tool), undefined);
});

await check('a stroke ends when the tool or its plugin does', async page => {
  await open(page);
  await register(page);
  const start = async () => {
    await page.evaluate(() => canvas.setTool('pen'));
    await drag(page, [-150, -100], [-50, -60]);
    assert(phases(await take(page)).includes('move'));
  };
  const rest = async () => {
    await page.mouse.up();
    return phases(strip(await take(page)));
  };
  await start();
  await page.evaluate(() => canvas.setTool('default'));
  assert.deepEqual(await rest(), ['cancel', 'off']);
  await start();
  await page.keyboard.press('Escape');
  assert.deepEqual(await rest(), ['cancel', 'off']);
  await start();
  await page.evaluate(() => tool.dispose());
  assert.deepEqual(await rest(), ['cancel', 'off']);
  assert.equal(await page.getByTestId('extension-canvas-tools').count(), 0);
  await register(page);
  await start();
  await page.evaluate(() => host.disable([...host.entries.values()][0]));
  assert.deepEqual(await rest(), []);
  assert.equal(await page.getByTestId('extension-canvas-tools').count(), 0);
  assert.equal(
    await page.evaluate(() => gfx.tool.currentToolName$.value),
    'default'
  );
});

await check('several tools share a menu, also for the keyboard', async page => {
  await open(page);
  await register(page);
  await page.evaluate(() =>
    ctx.canvas.registerTool({
      id: 'ruler',
      title: 'My ruler',
      onPointer: () => {},
    })
  );
  const button = page.getByTestId('extension-canvas-tools');
  assert.equal(await button.getAttribute('aria-label'), 'Plugins');
  await button.focus();
  await page.keyboard.press('Enter');
  await page.getByText('My ruler', { exact: true }).click();
  assert.equal(await page.evaluate(() => canvas.tool), 'ruler');
  const errors = await page.evaluate(() =>
    [
      () => canvas.setTool('none'),
      () => ctx.canvas.registerTool({ id: 'pen', title: 'x', onPointer() {} }),
      () => ctx.canvas.registerTool({ id: 'x', title: '', onPointer() {} }),
    ].map(run => {
      try {
        run();
      } catch (error) {
        return error.code;
      }
      return 'done';
    })
  );
  assert.deepEqual(errors, ['not_found', 'conflict', 'invalid']);
  // The hand tool in between comes back to the tool.
  await page.mouse.move(...(await client(page, [-100, -100])));
  await page.keyboard.down('Space');
  assert.equal(await page.evaluate(() => canvas.tool), undefined);
  await page.keyboard.up('Space');
  assert.equal(await page.evaluate(() => canvas.tool), 'ruler');
});

await check(
  'a read-only canvas has only tools that change nothing',
  async page => {
    await open(page, { readonly: true });
    await register(page);
    assert.equal(
      await page.evaluate(() => {
        try {
          canvas.setTool('pen');
        } catch (error) {
          return error.code;
        }
      }),
      'read_only'
    );
    await page.evaluate(() => {
      tool.dispose();
      events.length = 0;
    });
    await register(page, { readonly: true });
    await page.evaluate(() => canvas.setTool('pen'));
    await drag(page, [-150, -100], [-50, -60]);
    await page.mouse.up();
    const seen = phases(strip(await take(page)));
    assert.deepEqual([seen[0], seen[1], seen.at(-1)], ['on', 'down', 'up']);
  }
);

const pointer = (page, type, id, [x, y], more = {}) =>
  page.evaluate(
    ([type, id, x, y, more]) => {
      const root = document.querySelector('affine-edgeless-root');
      root.dispatchEvent(
        new PointerEvent(type, {
          pointerId: id,
          pointerType: 'touch',
          isPrimary: id === 11,
          clientX: x,
          clientY: y,
          bubbles: true,
          composed: true,
          cancelable: true,
          ...more,
        })
      );
    },
    [type, id, x, y, more]
  );

await check(
  'a pen has pressure, and two fingers move the canvas',
  async page => {
    await open(page);
    await register(page);
    await page.evaluate(() => canvas.setTool('pen'));
    const [x, y] = await client(page, [-100, -100]);
    await take(page);
    const pen = { pointerType: 'pen', pressure: 0.25 };
    await pointer(page, 'pointerdown', 11, [x, y], pen);
    await pointer(page, 'pointermove', 11, [x + 20, y], {
      ...pen,
      pressure: 0.75,
    });
    await pointer(page, 'pointerup', 11, [x + 20, y], pen);
    assert.deepEqual(
      (await take(page)).map(({ phase, pressure, pointerType }) => [
        phase,
        pressure,
        pointerType,
      ]),
      [
        ['down', 0.25, 'pen'],
        ['move', 0.75, 'pen'],
        ['up', 0.25, 'pen'],
      ]
    );
    const zoom = () => page.evaluate(() => canvas.viewport().zoom);
    await pointer(page, 'pointerdown', 11, [x, y]);
    await pointer(page, 'pointermove', 11, [x + 5, y]);
    await pointer(page, 'pointerdown', 12, [x + 100, y]);
    assert.deepEqual(phases(await take(page)), ['down', 'move', 'cancel']);
    for (let step = 1; step < 6; step++) {
      await pointer(page, 'pointermove', 11, [x + 5 - step * 8, y]);
      await pointer(page, 'pointermove', 12, [x + 100 + step * 8, y]);
    }
    assert((await zoom()) > 1.1, String(await zoom()));
    // The finger that stays does not start to draw.
    await pointer(page, 'pointerup', 12, [x + 140, y]);
    await pointer(page, 'pointermove', 11, [x, y + 30]);
    await pointer(page, 'pointerup', 11, [x, y + 30]);
    assert.deepEqual(await take(page), []);
    await pointer(page, 'pointerdown', 11, [x, y]);
    await pointer(page, 'pointercancel', 11, [x, y]);
    assert.deepEqual(phases(await take(page)), ['down', 'cancel']);
  }
);

const rectOf = (page, selector) =>
  page.evaluate(selector => {
    const { x, y, width, height } = document
      .querySelector(selector)
      .getBoundingClientRect();
    return [x, y, width, height];
  }, selector);
const near = (actual, expected, name) =>
  actual.forEach((value, index) =>
    assert(
      Math.abs(value - expected[index]) <= 1,
      `${name}: ${actual}, ${expected}`
    )
  );

await check('an overlay in canvas space stays on its place', async page => {
  await open(page);
  await page.evaluate(() => {
    const box = document.createElement('div');
    box.id = 'box';
    box.style.cssText =
      'position:absolute;left:-80px;top:-60px;width:120px;height:40px;background:#f008;pointer-events:none';
    window.mounted = canvas.mount(box, { space: 'canvas' });
  });
  const agrees = async name => {
    const [from, to, origin] = await page.evaluate(() => [
      canvas.toClient([-80, -60]),
      canvas.toClient([40, -20]),
      canvas.toCanvas(canvas.toClient([-80, -60])),
    ]);
    near(origin, [-80, -60], name);
    near(
      await rectOf(page, '#box'),
      [...from, to[0] - from[0], to[1] - from[1]],
      name
    );
  };
  // AFFiNE takes a new size only 200 ms after the last change.
  const agreesSoon = async name => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      try {
        return await agrees(name);
      } catch {
        await page.waitForTimeout(50);
      }
    }
    await agrees(name);
  };
  await agrees('start');
  await page.evaluate(() => canvas.setViewport([30, -20], 0.5));
  await agrees('zoom out');
  await page.evaluate(() => canvas.setViewport([-50, 10], 2.5));
  await agrees('zoom in');
  await page.evaluate(() => {
    document.querySelector('.pane').style.width = '420px';
  });
  await settle(page);
  await agreesSoon('resize');
  // A second pane pushes this one aside.
  await page.evaluate(async () => {
    addNote('b');
    const other = await openEditor('b', 'right', 'edgeless');
    const pane = other.closest('.pane');
    pane.parentElement.prepend(pane);
  });
  await settle(page);
  await agreesSoon('split view');
  // The shape below agrees with the overlay on it.
  await page.evaluate(() => {
    canvas.setViewport([0, 0], 1);
    mounted.dispose();
  });
  assert.equal(await page.locator('#box').count(), 0);
});

await check(
  'an overlay lets the gestures through that it names',
  async page => {
    await open(page);
    const mount = passthrough =>
      page.evaluate(passthrough => {
        window.mounted?.dispose();
        const box = document.createElement('div');
        box.id = 'box';
        box.style.cssText = 'position:absolute;inset:0;touch-action:none';
        window.cancelled = 0;
        box.addEventListener('pointercancel', () => window.cancelled++);
        window.mounted = canvas.mount(box, { passthrough });
        canvas.setViewport([0, 0], 1);
      }, passthrough);
    const view = () => page.evaluate(() => canvas.viewport());
    const [x, y] = await client(page, [0, 0]);
    await page.mouse.move(x, y);
    await mount([]);
    await page.mouse.wheel(0, 100);
    await settle(page);
    assert.deepEqual((await view()).center, [0, 0]);
    await mount(['wheel']);
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => canvas.viewport().center[1]);
    await settle(page);
    near((await view()).center, [0, 100], 'wheel');
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Control');
    await settle(page);
    assert.equal((await view()).zoom, 1);
    await mount(['wheel', 'pinch', 'pan']);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 100);
    await page.keyboard.up('Control');
    await settle(page);
    assert((await view()).zoom < 1);
    await mount(['pinch', 'pan']);
    const touch = (type, id, [x, y]) =>
      page.evaluate(
        ([type, id, x, y]) =>
          document.querySelector('#box').dispatchEvent(
            new PointerEvent(type, {
              pointerId: id,
              pointerType: 'touch',
              clientX: x,
              clientY: y,
              bubbles: true,
              cancelable: true,
            })
          ),
        [type, id, x, y]
      );
    await touch('pointerdown', 1, [x - 50, y]);
    await touch('pointerdown', 2, [x + 50, y]);
    assert.equal(await page.evaluate(() => cancelled), 1);
    await touch('pointermove', 1, [x - 100, y]);
    await touch('pointermove', 2, [x + 100, y]);
    const { zoom, center } = await view();
    near([zoom, ...center], [2, 0, 0], 'pinch');
    await touch('pointermove', 1, [x - 100, y + 40]);
    await touch('pointermove', 2, [x + 100, y + 40]);
    near((await view()).center, [0, -20], 'pan');
    await touch('pointerup', 1, [x, y]);
    await touch('pointerup', 2, [x, y]);
  }
);

await check('the wheel moves the view also from an overlay', async page => {
  await open(page);
  // Before the mouse was on the canvas, and then with the focus on the overlay.
  await page.evaluate(() => {
    const box = document.createElement('div');
    box.style.cssText = 'position:absolute;inset:0';
    box.innerHTML = '<button>On it</button>';
    canvas.mount(box, { passthrough: ['wheel'] });
    canvas.setViewport([0, 0], 1);
  });
  const [x, y] = await client(page, [0, 0]);
  await page.mouse.move(x, y);
  for (const [name, at] of [
    ['mouse', 100],
    ['focus', 200],
  ]) {
    if (name === 'focus') {
      await page.getByRole('button', { name: 'On it' }).focus();
    }
    await page.mouse.wheel(0, 100);
    await page
      .waitForFunction(at => canvas.viewport().center[1] >= at - 1, at)
      .catch(() => assert.fail(`${name}: the view did not move`));
  }
  const isActive = await page.evaluate(
    () => document.querySelector('editor-host').std.event.active
  );
  assert.equal(isActive, false, 'the keys stay with the overlay');
});

/** The colour of one pixel of a picture, or its size. */
const inspect = (page, points) =>
  page.evaluate(async points => {
    const picture = await createImageBitmap(window.picture);
    const view = document.createElement('canvas');
    [view.width, view.height] = [picture.width, picture.height];
    const context = view.getContext('2d');
    context.drawImage(picture, 0, 0);
    return {
      type: window.picture.type,
      size: [picture.width, picture.height],
      pixels: points.map(([x, y]) => [
        ...context.getImageData(x, y, 1, 1).data,
      ]),
    };
  }, points);
const isColor = ([r, g, b, a], [er, eg, eb, ea = 255], name) =>
  assert(
    [r - er, g - eg, b - eb, a - ea].every(by => Math.abs(by) < 12),
    `${name}: ${[r, g, b, a]}, expected ${[er, eg, eb, ea]}`
  );
const codeOf = (page, fn, arg) =>
  page.evaluate(
    async ([source, arg]) => {
      try {
        await (0, eval)(`(${source})`)(arg);
      } catch (error) {
        const { name, code, message } = error;
        return [name === 'AbortError' ? name : code, message];
      }
    },
    [String(fn), arg]
  );

await check('pictures have exact bounds and what lies in them', async page => {
  await open(page);
  await page.evaluate(async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0000ff"/></svg>';
    const blob = new Blob([svg], { type: 'image/svg+xml' });
    const plain = color => ({
      filled: true,
      style: { fill: color, strokeStyle: 'none', radius: 0 },
    });
    window.image = await canvas.prepareImage?.(blob);
    window.ids = edit(doc => ({
      red: canvas.insertElement(doc, shape(0, 0, plain('#ff0000'))),
      green: canvas.insertElement(doc, shape(50, 0, plain('#00ff00'))),
      // Far outside of what is on screen.
      note: canvas.insertElement(doc, {
        kind: 'note',
        bounds: [5000, 0, 300, 120],
        text: 'Far away',
        style: { fill: '#ffff00' },
      }),
      text: canvas.insertElement(
        doc,
        shape(0, 200, { text: 'A <b> & "c"', style: { fill: '#ffffff' } })
      ),
    }));
    window.picture = await canvas.render({
      bounds: [0, 0, 200, 60],
      background: '#ffffff',
    });
  });
  let found = await inspect(page, [
    [20, 30],
    [80, 30],
    [170, 30],
  ]);
  assert.deepEqual([found.type, ...found.size], ['image/png', 200, 60]);
  isColor(found.pixels[0], [255, 0, 0], 'left');
  isColor(found.pixels[1], [0, 255, 0], 'on top');
  isColor(found.pixels[2], [255, 255, 255], 'background');
  // Only some elements, larger, on nothing.
  await page.evaluate(async () => {
    window.picture = await canvas.render({
      ids: [ids.red],
      bounds: [0, 0, 200, 60],
      background: 'transparent',
      scale: 2,
    });
  });
  found = await inspect(page, [
    [160, 60],
    [300, 60],
  ]);
  assert.deepEqual(found.size, [400, 120]);
  isColor(found.pixels[0], [255, 0, 0], 'alone');
  isColor(found.pixels[1], [0, 0, 0, 0], 'transparent');
  // A block outside the view.
  await page.evaluate(async () => {
    // The bundle of this test has no style sheets of BlockSuite.

    document.head.insertAdjacentHTML(
      'beforeend',

      '<style>edgeless-note-background{position:absolute;inset:0;z-index:-1}[data-testid=edgeless-note-container]{position:relative;height:100%}</style>'
    );

    const before = gfx.getElementById(ids.note).xywh;
    window.picture = await canvas.render({ ids: [ids.note] });
    await new Promise(resolve => requestAnimationFrame(resolve));
    if (gfx.getElementById(ids.note).xywh !== before)
      throw new Error('Taking a picture changed the note');
  });
  found = await inspect(page, [[290, 30]]);
  assert.deepEqual(found.size, [332, 152]);
  isColor(found.pixels[0], [255, 255, 0], 'note');
  // The same as a drawing.
  const source = await page.evaluate(async () => {
    const svg = await canvas.render({
      ids: [ids.red, ids.green, ids.text],
      format: 'svg',
    });
    window.svg = svg;
    return svg.text();
  });
  assert(/&lt;b&gt;.*&amp;/s.test(source), source);
  const size = await page.evaluate(async () => {
    const parsed = new DOMParser().parseFromString(
      await svg.text(),
      'image/svg+xml'
    );
    const image = new Image();
    image.src = URL.createObjectURL(svg);
    await image.decode();
    const view = document.createElement('canvas');
    [view.width, view.height] = [image.width, image.height];
    view.getContext('2d').drawImage(image, 0, 0);
    window.picture = await new Promise(done => view.toBlob(done));
    return [parsed.querySelector('parsererror')?.textContent ?? ''];
  });
  assert.deepEqual(size, ['']);
  found = await inspect(page, [
    [36, 46],
    [96, 46],
  ]);
  isColor(found.pixels[0], [255, 0, 0], 'svg left');
  isColor(found.pixels[1], [0, 255, 0], 'svg right');
});

await check('a drawing agrees with the picture for every kind', async page => {
  await open(page);
  const difference = await page.evaluate(async () => {
    const bounds = [-20, -20, 700, 420];
    edit(doc => {
      const style = { fill: '#ffcc00', stroke: '#0000ff', strokeWidth: 4 };
      const kinds = ['rect', 'ellipse', 'diamond', 'triangle'];
      const made = kinds.map((kind, index) =>
        canvas.insertElement(
          doc,
          shape(index * 160, 0, { shape: kind, style, rotate: index * 15 })
        )
      );
      canvas.insertElement(
        doc,
        shape(0, 300, { style: { ...style, radius: 0.2, strokeStyle: 'dash' } })
      );
      for (const [index, mode] of ['straight', 'orthogonal', 'curve'].entries())
        canvas.insertElement(doc, {
          kind: 'connector',
          source: { id: made[index] },
          target: { at: [150 + index * 150, 250] },
          mode,
          label: 'go',
          startArrow: 'circle',
          endArrow: ['arrow', 'triangle', 'diamond'][index],
          style: { strokeWidth: 4, stroke: '#ff0000' },
        });
      canvas.insertElement(doc, {
        kind: 'brush',
        points: [
          [200, 320],
          [260, 380],
          [330, 310],
        ],
        style: { stroke: '#008800', strokeWidth: 8 },
      });
      canvas.insertElement(doc, {
        kind: 'text',
        bounds: [400, 320, 200, 30],
        text: 'Plain text',
      });
    });
    const pixels = async blob => {
      const image = new Image();
      image.src = URL.createObjectURL(blob);
      await image.decode();
      const view = document.createElement('canvas');
      [view.width, view.height] = [700, 420];
      const context = view.getContext('2d');
      context.drawImage(image, 0, 0);
      return context.getImageData(0, 0, 700, 420).data;
    };
    // Each export is a separate reviewed request. A second confirmation
    // cannot take over an open prompt.
    const picture = async format =>
      pixels(await canvas.render({ bounds, format, background: '#ffffff' }));
    const png = await picture('png');
    const svg = await picture('svg');
    let [different, drawn] = [0, 0];
    for (let at = 0; at < png.length; at += 4) {
      const by = [0, 1, 2].map(i => Math.abs(png[at + i] - svg[at + i]));
      if (Math.max(...by) > 128) different++;
      if (png[at] + png[at + 1] + png[at + 2] < 700) drawn++;
    }
    return different / drawn;
  });
  // Text and edges are smoothed in another way.
  assert(difference < 0.03, `${difference}`);
});

await check(
  'a picture fails with the reason, and can be stopped',
  async page => {
    await open(page);
    const id = await page.evaluate(() =>
      edit(doc =>
        canvas.insertImage(doc, {
          caption: 'gone',
          sourceId: 'missing',
          size: 10,
          bounds: [0, 0, 80, 60],
        })
      )
    );
    const [code, message] = await codeOf(page, () => canvas.render());
    assert.equal(code, 'not_downloaded');
    assert(message.includes(id), message);
    const codes = [];
    for (const options of [
      { bounds: [0, 0, 100_000, 100] },
      { bounds: [0, 0, 100, 100], scale: 0 },
      { ids: ['none'] },
      { ids: [] },
      { format: 'gif' },
    ])
      codes.push(
        (await codeOf(page, options => canvas.render(options), options))?.[0]
      );
    assert.deepEqual(codes, [
      'limit',
      'invalid',
      'not_found',
      'invalid',
      'invalid',
    ]);
    const aborted = await codeOf(page, async () => {
      const controller = new AbortController();
      const picture = canvas.render({ signal: controller.signal });
      controller.abort();
      await picture;
    });
    assert.equal(aborted[0], 'AbortError');
  }
);

const frames = page =>
  page.evaluate(() => {
    window.frames3 = [0, 1, 2].map(index =>
      edit(doc =>
        canvas.insertElement(doc, {
          kind: 'frame',
          title: `Slide ${index}`,
          bounds: [index * 1000, 0, 400, 300],
        })
      )
    );
  });

await check('a PDF has a page for each frame', async page => {
  await open(page);
  await frames(page);
  const { type, head, pages } = await page.evaluate(async () => {
    const pdf = await canvas.render({ ids: frames3, format: 'pdf' });
    const text = await pdf.text();
    return { type: pdf.type, head: text.slice(0, 5), pages: pdf.size };
  });
  assert.deepEqual([type, head], ['application/pdf', '%PDF-']);
  assert(pages > 1000);
});

await check('a presentation shows the chosen frames', async page => {
  await open(page);
  await frames(page);
  const at = () =>
    page.evaluate(() => canvas.viewport().center.map(Math.round));
  await page.evaluate(async () => {
    window.seen = [];
    window.show = await canvas.present({
      frames: [frames3[2], frames3[0]],
      start: frames3[0],
    });
    show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
  });
  // Full screen, if the browser allows it, goes to the frame once more.
  await page.waitForTimeout(1000);
  assert.deepEqual(await at(), [200, 150]);
  assert.equal(await page.evaluate(() => show.next()), false);
  assert.equal(await page.evaluate(() => show.previous()), true);
  await settle(page);
  assert.deepEqual(await at(), [2200, 150]);
  assert.equal(
    (await codeOf(page, () => show.goTo(frames3[1])))[0],
    'not_found'
  );
  assert.equal((await codeOf(page, () => canvas.present()))[0], 'busy');
  await page.keyboard.press('ArrowRight');
  await settle(page);
  assert.deepEqual(await at(), [200, 150]);
  assert.equal(await page.evaluate(() => frames3.indexOf(show.current)), 0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => seen.at(-1) === 'end');
  assert.deepEqual(await page.evaluate(() => seen), [2, 0, 'end']);
  assert.equal((await codeOf(page, () => show.next()))[0], 'closed');
});

await check(
  'a presentation ends with Back, its signal or the plugin',
  async page => {
    await open(page);
    await frames(page);
    await page.evaluate(() => (stores.a.readonly = true));
    const begin = () =>
      page.evaluate(async () => {
        window.stop = new AbortController();
        window.show = await canvas.present({ signal: stop.signal });
      });
    const name = () => page.evaluate(() => gfx.tool.currentToolName$.value);
    const over = async () => {
      await page.waitForFunction(() => show.current === undefined);
      assert.notEqual(await name(), 'frameNavigator');
      assert.equal(await page.locator('dialog').count(), 0);
      await page.waitForTimeout(500);
    };
    await begin();
    assert.equal(await name(), 'frameNavigator');
    // What the mobile app does for the system's Back button.
    await page.evaluate(() =>
      document
        .querySelector('dialog[open]')
        .dispatchEvent(new Event('cancel', { cancelable: true }))
    );
    await over();
    await begin();
    await page.evaluate(() => stop.abort());
    await over();
    await begin();
    await page.evaluate(() => show.dispose());
    await over();
    await begin();
    await page.evaluate(() => host.disable([...host.entries.values()][0]));
    await over();
  }
);

await check(
  'a presentation that ends at once leaves full screen as well',
  async page => {
    await open(page);
    await frames(page);
    const isFull = () => page.evaluate(() => !!document.fullscreenElement);
    const begin = () =>
      page.evaluate(async () => void (window.show = await canvas.present()));
    const ended = async how => {
      // Full screen comes a moment after the browser was asked for it, and a
      // busy browser takes its time to leave it.
      await page.waitForTimeout(1000);
      await page
        .waitForFunction(() => !document.fullscreenElement)
        .catch(() => assert.fail(`${how}: still in full screen`));
      assert.notEqual(
        await page.evaluate(() => gfx.tool.currentToolName$.value),
        'frameNavigator',
        how
      );
    };
    await begin();
    await page.waitForFunction(() => document.fullscreenElement);
    await page.evaluate(() => show.dispose());
    await ended('dispose later');
    await page.evaluate(async () => (await canvas.present()).dispose());
    await ended('dispose');
    await page.evaluate(async () => {
      const stop = new AbortController();
      const shown = canvas.present({ signal: stop.signal }).catch(() => {});
      await Promise.resolve();
      stop.abort();
      await shown;
    });
    await ended('abort');
    // Another tool ends it too. Full screen that comes only after that is left,
    // and one that is there stays, so that one can draw on the slide.
    await page.evaluate(async () => {
      const request = Element.prototype.requestFullscreen;
      Element.prototype.requestFullscreen = async function (...options) {
        Element.prototype.requestFullscreen = request;
        await new Promise(resolve => (window.goOn = resolve));
        return request.apply(this, options);
      };
      await canvas.present();
      canvas.setTool('default');
      setTimeout(goOn, 100);
    });
    await ended('another tool before full screen');
    await begin();
    await page.waitForFunction(() => document.fullscreenElement);
    await page.waitForTimeout(100);
    await page.evaluate(() => canvas.setTool('default'));
    await page.waitForTimeout(1000);
    assert.deepEqual(
      await page.evaluate(() => [
        show.current,
        gfx.tool.currentToolName$.value,
      ]),
      [undefined, 'default']
    );
    assert.equal(await isFull(), true, 'another tool in full screen');
    await page.evaluate(() => document.exitFullscreen());
    await ended('left after another tool');
    // The next one starts while the browser still leaves full screen.
    await begin();
    await page.waitForFunction(() => document.fullscreenElement);
    await page.evaluate(async () => {
      show.dispose();
      window.show = await canvas.present();
    });
    await page.waitForTimeout(1000);
    assert.notEqual(await page.evaluate(() => show.current), undefined);
    await page.evaluate(() => show.dispose());
    await ended('second');
    // A video on the canvas can be in full screen above it.
    await begin();
    await page.waitForFunction(() => document.fullscreenElement);
    await page.evaluate(async () => {
      window.above = document.createElement('div');
      document.fullscreenElement.append(above);
      await above.requestFullscreen();
      show.dispose();
    });
    await ended('below a video');
    await begin();
    await page.waitForFunction(() => document.fullscreenElement);
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => show.current === undefined);
    await ended('left by the browser');
    // Moving the view before the browser is ready does not end it.
    for (const readonly of [false, true]) {
      await page.evaluate(readonly => {
        stores.a.readonly = readonly;
        const request = Element.prototype.requestFullscreen;
        Element.prototype.requestFullscreen = async function (...options) {
          Element.prototype.requestFullscreen = request;
          await new Promise(resolve => setTimeout(resolve, 400));
          return request.apply(this, options);
        };
      }, readonly);
      await begin();
      await page.keyboard.down('Space');
      await page.waitForFunction(() => document.fullscreenElement);
      await page.waitForTimeout(500);
      assert.equal(await isFull(), true, 'moving the view');
      await page.keyboard.up('Space');
      await page.waitForTimeout(500);
      assert.equal(await isFull(), true, 'after moving the view');
      await page.evaluate(() => show.dispose());
      await ended('after moving the view');
    }
  }
);

await check('a presentation goes on where the view was moved', async page => {
  await open(page);
  await frames(page);
  const at = () =>
    page.evaluate(() => canvas.viewport().center.map(Math.round));
  await page.evaluate(async () => {
    window.seen = [];
    window.show = await canvas.present({
      frames: [frames3[2], frames3[0], frames3[1]],
    });
    show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
    show.next();
  });
  await page.waitForTimeout(1000);
  assert.deepEqual(await at(), [200, 150]);
  await page.keyboard.down('Space');
  await page.waitForTimeout(200);
  const { x, y } = await page.evaluate(() => {
    const { left, top } = gfx.viewport;
    return { x: left + 300, y: top + 300 };
  });
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 40, y, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up('Space');
  await page.waitForTimeout(700);
  const moved = await at();
  assert(moved[0] > 200, `The view stays where it was moved: ${moved}`);
  assert.equal(await page.evaluate(() => frames3.indexOf(show.current)), 0);
  await page.keyboard.press('ArrowRight');
  await settle(page);
  assert.equal(await page.evaluate(() => frames3.indexOf(show.current)), 1);
  assert.equal(await page.evaluate(() => show.next()), false);
  // Chosen while the hand tool has the canvas.
  await page.keyboard.down('Space');
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => show.previous()), true);
  assert.equal(await page.evaluate(() => show.previous()), true);
  await page.keyboard.up('Space');
  await page.waitForTimeout(700);
  assert.equal(await page.evaluate(() => frames3.indexOf(show.current)), 2);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => seen.at(-1) === 'end');
  assert.deepEqual(await page.evaluate(() => seen), [0, 1, 2, 'end']);
});

await check('a presentation can end while the view is moved', async page => {
  await open(page);
  await frames(page);
  for (const readonly of [false, true]) {
    await page.evaluate(async readonly => {
      stores.a.readonly = readonly;
      window.show = await canvas.present();
    }, readonly);
    await page.waitForFunction(() => document.fullscreenElement);
    await page.keyboard.down('Space');
    await page.waitForTimeout(200);
    await page.evaluate(() => show.dispose());
    await page.keyboard.up('Space');
    await page.waitForTimeout(1000);
    assert.deepEqual(
      await page.evaluate(() => [
        gfx.tool.currentToolName$.value,
        !!document.fullscreenElement,
      ]),
      [readonly ? 'pan' : 'default', false]
    );
  }
  // The next one is not taken for one that already runs.
  await page.evaluate(async () => (await canvas.present()).dispose());
});

await check(
  'presentations of two editors do not end each other',
  async page => {
    await open(page);
    await frames(page);
    await page.evaluate(async () => {
      const show = await canvas.present();
      window.present = gfx.tool.currentToolOption$.peek().toolType;
      show.dispose();
      addNote('b');
      await openEditor('b', 'right', 'edgeless');
      window.both = [...document.querySelectorAll('affine-edgeless-root')];
      window.barOf = root => {
        const widget = root.querySelector('edgeless-toolbar-widget');
        return (widget.shadowRoot ?? widget).querySelector(
          'presentation-toolbar'
        );
      };
    });
    assert.equal(await page.evaluate(() => both.length), 2);
    const full = on =>
      page.waitForFunction(on => !!document.fullscreenElement === on, on);
    await full(false);
    await page.waitForTimeout(500);
    await page.evaluate(() => both[0].gfx.tool.setTool(present));
    await full(true);
    await page.waitForTimeout(500);
    // As its buttons do: it goes on in the window.
    await page.evaluate(() => barOf(both[0])._toggleFullScreen());
    await full(false);
    await page.waitForTimeout(500);
    await page.evaluate(() => both[1].gfx.tool.setTool(present));
    await full(true);
    await page.waitForTimeout(500);
    await page.evaluate(() => barOf(both[1])._exitPresentation());
    await full(false);
    await page.waitForTimeout(500);
    await page.evaluate(() => barOf(both[0])._toggleFullScreen());
    await full(true);
    await page.waitForTimeout(1000);
    assert.deepEqual(
      await page.evaluate(() => [
        !!document.fullscreenElement,
        ...both.map(({ gfx }) => gfx.tool.currentToolName$.value),
      ]),
      [true, 'frameNavigator', 'default']
    );
    // The last frame is deleted while the view is moved.
    await page.evaluate(() => {
      const bar = barOf(both[0]);
      bar._currentFrameIndex = bar._frames.length - 1;
    });
    await page.waitForTimeout(500);
    await page.keyboard.down('Space');
    await page.waitForTimeout(200);
    await page.evaluate(() =>
      stores.a.deleteBlock(stores.a.getModelById(frames3[2]))
    );
    await page.keyboard.up('Space');
    await page.waitForTimeout(500);
    assert.deepEqual(
      await page.evaluate(() => {
        const { _frames, _currentFrameIndex } = barOf(both[0]);
        return [_frames.length, _currentFrameIndex];
      }),
      [2, 1]
    );
  }
);

await check(
  'Escape ends a presentation while the view is moved',
  async page => {
    await open(page);
    await frames(page);
    await page.evaluate(async () => {
      const show = await canvas.present();
      window.present = gfx.tool.currentToolOption$.peek().toolType;
      show.dispose();
    });
    const isFull = () => page.evaluate(() => !!document.fullscreenElement);
    const name = () => page.evaluate(() => gfx.tool.currentToolName$.value);
    // Chromium hears Escape itself while something is in full screen.
    const leave = {
      key: () => page.keyboard.press('Escape'),
      browser: () => page.evaluate(() => document.exitFullscreen()),
    };
    for (const [how, run] of Object.entries(leave)) {
      for (const isPlugin of [false, true]) {
        await page.waitForTimeout(600);
        await page.evaluate(async isPlugin => {
          window.ends = 0;
          if (isPlugin) {
            window.show = await canvas.present();
            show.onDidChange(id => (ends += id ? 0 : 1));
          } else {
            gfx.tool.setTool(present);
          }
        }, isPlugin);
        await page.waitForFunction(() => document.fullscreenElement);
        await page.waitForTimeout(500);
        await page.keyboard.down('Space');
        await page.waitForTimeout(200);
        await run();
        await page.waitForTimeout(300);
        await page.keyboard.up('Space');
        await page.waitForTimeout(1000);
        const state = [how, isPlugin, await name(), await isFull()];
        assert.deepEqual(state, [how, isPlugin, 'default', false]);
        assert.equal(await page.evaluate(() => ends), isPlugin ? 1 : 0);
      }
    }
    // A move without Escape goes on, also after the ones that ended.
    await page.evaluate(() => gfx.tool.setTool(present));
    await page.waitForFunction(() => document.fullscreenElement);
    await page.keyboard.down('Space');
    await page.waitForTimeout(300);
    await page.keyboard.up('Space');
    await page.waitForTimeout(700);
    assert.deepEqual([await name(), await isFull()], ['frameNavigator', true]);
  }
);

await check(
  'a frame deleted while the view is moved is not kept',
  async page => {
    await open(page);
    await frames(page);
    const at = () =>
      page.evaluate(() => canvas.viewport().center.map(Math.round));
    const centers = await page.evaluate(() =>
      frames3.map(id => {
        const { x, y, w, h } = gfx.getElementById(id).elementBound;
        return [x + w / 2, y + h / 2].map(Math.round);
      })
    );
    // The last frame in the order of a plugin, and one in the middle.
    await page.evaluate(async () => {
      window.seen = [];
      window.show = await canvas.present({
        frames: [frames3[1], frames3[2], frames3[0]],
        start: frames3[2],
      });
      show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
    });
    await page.waitForTimeout(1000);
    assert.deepEqual(await at(), centers[2]);
    const remove = async index => {
      await page.keyboard.down('Space');
      await page.waitForTimeout(200);
      await page.evaluate(
        index => stores.a.deleteBlock(stores.a.getModelById(frames3[index])),
        index
      );
      await page.keyboard.up('Space');
      await page.waitForTimeout(700);
    };
    await remove(2);
    assert.deepEqual(await at(), centers[0]);
    await remove(0);
    assert.deepEqual(await at(), centers[1]);
    assert.deepEqual(await page.evaluate(() => seen), [0, 1]);
    await page.evaluate(() => show.dispose());
  }
);

const barText = page =>
  page.evaluate(() => {
    const toolbar = editor.querySelector('edgeless-toolbar-widget');
    return (toolbar.shadowRoot ?? toolbar)
      .querySelector('presentation-toolbar')
      .shadowRoot.querySelector('.edgeless-frame-navigator-count')
      .textContent.trim();
  });
/** Leave full screen as Chromium does it for Escape. */
const leaveFull = page => page.evaluate(() => document.exitFullscreen());
const viewAt = page =>
  page.evaluate(() => canvas.viewport().center.map(Math.round));
/** Runs `during` while the space bar moves the view by some pixels. */
const move = async (page, during, by = 40) => {
  await page.keyboard.down('Space');
  await page.waitForTimeout(200);
  if (by) {
    const { x, y } = await page.evaluate(() => {
      const { left, top } = gfx.viewport;
      return { x: left + 300, y: top + 300 };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - by, y, { steps: 4 });
    await page.mouse.up();
  }
  await during?.();
  await page.keyboard.up('Space');
  await page.waitForTimeout(700);
};
const startShow = async (page, options) => {
  await page.evaluate(async ({ frames, start }) => {
    const seen = (window.seen = []);
    window.show = await canvas.present({
      frames: frames.map(i => frames3[i]),
      start: start === undefined ? undefined : frames3[start],
    });
    show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
  }, options);
  await page.waitForTimeout(1000);
};

await check('one can draw on a slide in full screen', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const { requestFullscreen } = Element.prototype;
    Element.prototype.requestFullscreen = async function (...options) {
      await new Promise(resolve => setTimeout(resolve, window.delay));
      return requestFullscreen.apply(this, options);
    };
  });
  const state = () =>
    page.evaluate(() => [
      gfx.tool.currentToolName$.value,
      !!document.fullscreenElement,
      window.seen,
    ]);
  const begin = delay =>
    page.evaluate(async delay => {
      window.delay = delay;
      window.seen = [];
      window.show = await canvas.present();
      window.presentTool = gfx.tool.currentToolOption$.peek().toolType;
      show.onDidChange(id => seen.push(id ?? 'end'));
    }, delay);
  const full = async () => {
    await page.waitForFunction(() => document.fullscreenElement);
    await page.waitForTimeout(100);
  };
  for (const [key, name] of [
    ['v', 'default'],
    ['p', 'brush'],
    ['h', 'pan'],
  ]) {
    await begin(0);
    await full();
    await page.keyboard.press(key);
    await page.waitForTimeout(1000);
    assert.deepEqual([key, ...(await state())], [key, name, true, ['end']]);
    assert.deepEqual([key, await viewAt(page)], [key, [200, 150]]);
    await leaveFull(page);
    await page.waitForTimeout(1000);
    assert.deepEqual([key, ...(await state())], [key, name, false, ['end']]);
    // Nobody asked for a full screen that comes after the end.
    await begin(400);
    await page.keyboard.press(key);
    assert.equal((await state())[1], false, 'pressed before it is full');
    await page.waitForTimeout(1400);
    assert.deepEqual([key, ...(await state())], [key, name, false, ['end']]);
  }
  // The next one goes on in the same full screen, and leaves it.
  await begin(0);
  await full();
  await page.evaluate(() => {
    show.onDidChange(async id => {
      if (!id) window.next = await canvas.present();
    });
  });
  await page.keyboard.press('v');
  await page.waitForTimeout(1500);
  assert.deepEqual((await state()).slice(0, 2), ['frameNavigator', true]);
  await page.evaluate(() => next.dispose());
  await page.waitForTimeout(1000);
  assert.deepEqual((await state()).slice(0, 2), ['default', false]);
  // AFFiNE's own does the same.
  await page.evaluate(() => gfx.tool.setTool(presentTool));
  await full();
  await page.keyboard.press('p');
  await page.waitForTimeout(1000);
  assert.deepEqual((await state()).slice(0, 2), ['brush', true]);
  assert.deepEqual(await viewAt(page), [200, 150]);
});

await check('the full screen of something else stays', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const { requestFullscreen } = Element.prototype;
    const outside = document.createElement('div');
    const inside = document.createElement('div');
    document.body.append(outside);
    gfx.std.host.append(inside);
    window.parts = { outside, inside };
    window.fill = name => requestFullscreen.call(parts[name]);
    window.begin = async () => {
      window.stop = new AbortController();
      window.show = await canvas.present({ signal: stop.signal });
    };
    window.refuse = () => {
      Element.prototype.requestFullscreen = () =>
        Promise.reject(new TypeError('Refused'));
    };
  });
  const ways = {
    dispose: () => show.dispose(),
    signal: () => stop.abort(),
    bar: () => barOf()._exitPresentation(),
  };
  await page.evaluate(() => {
    window.barOf = () => {
      const toolbar = editor.querySelector('edgeless-toolbar-widget');
      return (toolbar.shadowRoot ?? toolbar).querySelector(
        'presentation-toolbar'
      );
    };
  });
  for (const isRefused of [false, true]) {
    if (isRefused) await page.evaluate(() => refuse());
    for (const part of isRefused ? ['outside', 'inside'] : ['outside']) {
      for (const [name, end] of Object.entries(ways)) {
        if (isRefused) await page.evaluate(() => begin());
        await page.evaluate(part => fill(part), part);
        await page.waitForTimeout(500);
        if (!isRefused) await page.evaluate(() => begin());
        await page.evaluate(end);
        await page.waitForTimeout(700);
        assert.deepEqual(
          await page.evaluate(
            part => [
              gfx.tool.currentToolName$.value,
              document.fullscreenElement === parts[part],
            ],
            part
          ),
          ['default', true],
          `${isRefused} ${part} ${name}`
        );
        await leaveFull(page);
        await page.waitForTimeout(500);
      }
    }
  }
});

await check('a presentation stopped early leaves its slide', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const { style } = document.querySelector('.pane');
    style.cssText =
      'position:fixed;left:40px;top:60px;width:400px;height:500px;overflow:hidden';
  });
  await page.waitForTimeout(500);
  for (const wait of [0, 50, 100, 250]) {
    await page.evaluate(async wait => {
      const full = new Promise(resolve =>
        document.addEventListener('fullscreenchange', resolve, { once: true })
      );
      window.show = await canvas.present();
      await full;
      await new Promise(resolve => setTimeout(resolve, wait));
      show.dispose();
    }, wait);
    await page.waitForTimeout(1200);
    const [x, y] = await viewAt(page);
    assert(Math.hypot(x - 200, y - 150) <= 2, `${wait} ms: ${x}, ${y}`);
  }
});

await check(
  'full screen that comes before the presentation is ready is left',
  async page => {
    await open(page);
    await frames(page);
    const code = await codeOf(page, async () => {
      // The presentation finds its bar only once the screen is full.
      const { host } = gfx.std;
      const { querySelector } = Element.prototype;
      host.querySelector = selector =>
        selector === 'edgeless-toolbar-widget'
          ? null
          : querySelector.call(host, selector);
      const stop = new AbortController();
      const onFull = () => {
        delete host.querySelector;
        stop.abort();
      };
      document.addEventListener('fullscreenchange', onFull, { once: true });
      await canvas.present({ signal: stop.signal });
    });
    assert.equal(code[0], 'AbortError');
    await page.waitForTimeout(1000);
    assert.deepEqual(
      await page.evaluate(() => [
        gfx.tool.currentToolName$.value,
        !!document.fullscreenElement,
      ]),
      ['default', false]
    );
  }
);

await check('a presentation that ended moves the view no more', async page => {
  await open(page);
  await frames(page);
  const ways = {
    dispose: () => show.dispose(),
    plugin: () => host.disable([...host.entries.values()][0]),
  };
  for (const [name, end] of Object.entries(ways)) {
    await page.evaluate(
      async () => void (window.show = await canvas.present())
    );
    await page.waitForFunction(() => document.fullscreenElement);
    await page.waitForTimeout(100);
    await page.evaluate(end);
    await page.evaluate(() => gfx.viewport.setViewport(1, [7000, 7000]));
    await page.waitForTimeout(1000);
    const state = await page.evaluate(() => {
      const { centerX, centerY } = gfx.viewport;
      const isFull = !!document.fullscreenElement;
      return [isFull, ...[centerX, centerY].map(Math.round)];
    });
    assert.deepEqual([name, ...state], [name, false, 7000, 7000]);
  }
});

// The bar fits the frame a moment after each change of full screen.
for (const [when, isLeft] of [
  ['starts', false],
  ['ends', true],
]) {
  for (const [what, close] of Object.entries({
    note: () => {
      editor.remove();
      host.binding.view = () => undefined;
      host.binding.viewChanged.emit();
    },
    // The editor of the page takes its place.
    canvas: () => {
      const { view } = host.binding;
      host.binding.view = () => ({ ...view(), mode: 'page' });
      host.binding.viewChanged.emit();
    },
    plugin: () => host.disable([...host.entries.values()][0]),
  })) {
    await check(
      `the ${what} can close as a presentation ${when}`,
      async page => {
        await open(page);
        await frames(page);
        // Without a list, the bar asks the canvas for all its frames.
        await page.evaluate(async () => {
          window.show = await canvas.present();
          window.seen = [];
          show.onDidChange(id => seen.push(id ?? 'end'));
        });
        await page.waitForFunction(() => document.fullscreenElement);
        if (isLeft) {
          await page.waitForTimeout(600);
          await leaveFull(page);
        }
        await page.waitForTimeout(100);
        await page.evaluate(close);
        await page.waitForTimeout(1000);
        assert.deepEqual(
          await page.evaluate(() => [
            show.current,
            !!document.fullscreenElement,
            seen,
          ]),
          // A plugin that is off is not called.
          [undefined, false, what === 'plugin' && !isLeft ? [] : ['end']]
        );
      }
    );
  }
}

await check('a presentation without full screen', async page => {
  await open(page);
  await frames(page);
  const name = () => page.evaluate(() => gfx.tool.currentToolName$.value);
  // Refused by the browser, or not there at all as in Safari on an iPhone.
  for (const how of ['refused', 'absent']) {
    await page.evaluate(how => {
      for (const key of ['requestFullscreen', 'webkitRequestFullscreen']) {
        delete Element.prototype[key];
      }
      if (how === 'refused') {
        Element.prototype.requestFullscreen = () =>
          Promise.reject(new TypeError('Refused'));
      } else {
        Object.defineProperty(document, 'fullscreenElement', {
          value: undefined,
        });
      }
    }, how);
    const ways = {
      key: () => page.keyboard.press('Escape'),
      dispose: () => page.evaluate(() => show.dispose()),
      tool: () => page.keyboard.press('v'),
    };
    for (const [way, end] of Object.entries(ways)) {
      await startShow(page, { frames: [1, 2, 0], start: 2 });
      assert.deepEqual([way, await viewAt(page)], [way, [2200, 150]]);
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(300);
      assert.deepEqual([way, await viewAt(page)], [way, [200, 150]]);
      await end();
      await page.waitForTimeout(600);
      assert.deepEqual(
        [how, way, await name(), await page.evaluate(() => seen)],
        [how, way, 'default', [0, 'end']]
      );
    }
  }
});

await check('the view stays where a presentation ended', async page => {
  await open(page);
  await frames(page);
  for (const [order, steps] of [
    [[1, 2], 1],
    [[2, 0, 1], 0],
    [[2], 0],
  ]) {
    await startShow(page, { frames: order });
    for (let i = 0; i < steps; i++) {
      await page.keyboard.press('ArrowRight');
    }
    await page.waitForTimeout(500);
    const before = await viewAt(page);
    await leaveFull(page);
    await page.waitForTimeout(1000);
    assert.deepEqual([order, await viewAt(page)], [order, before]);
    assert.equal(await page.evaluate(() => seen.at(-1)), 'end');
  }
  // An ordinary one shows all frames again, also in the same moment.
  await startShow(page, { frames: [2] });
  await page.evaluate(async () => {
    window.presentTool = gfx.tool.currentToolOption$.peek().toolType;
    show.dispose();
    gfx.tool.setTool(presentTool);
  });
  await page.waitForTimeout(1000);
  assert.equal(await barText(page), '1 / 3');
});

await check('a move keeps the place in any order of frames', async page => {
  await open(page);
  await frames(page);
  const remove = index =>
    page.evaluate(
      index => stores.a.deleteBlock(stores.a.getModelById(frames3[index])),
      index
    );
  // One that is shown twice.
  await startShow(page, { frames: [0, 1, 0, 2] });
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press('ArrowRight');
  }
  await page.waitForTimeout(500);
  const before = await viewAt(page);
  await move(page);
  const moved = await viewAt(page);
  assert(moved[0] > before[0], `${moved} is right of ${before}`);
  assert.equal(await barText(page), '3 / 4');
  // One chosen during a move, with another one deleted in the same move.
  await move(page, async () => {
    await page.evaluate(() => show.goTo(frames3[2]));
    await remove(1);
    assert.equal(await page.evaluate(() => show.next()), false);
  });
  assert.equal(await barText(page), '3 / 3');
  assert.deepEqual(await page.evaluate(() => seen), [1, 0, 2]);
  await page.evaluate(() => show.dispose());
});

await check('a frame deleted during a move, without plugins', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    window.remove = index =>
      stores.a.deleteBlock(stores.a.getModelById(frames3[index]));
    window.centers = frames3.map(id => {
      const { x, y, w, h } = gfx.getElementById(id).elementBound;
      return [x + w / 2, y + h / 2].map(Math.round);
    });
  });
  const centers = await page.evaluate(() => centers);
  await startShow(page, { frames: [0] });
  await page.evaluate(() => {
    const { toolType } = gfx.tool.currentToolOption$.peek();
    show.dispose();
    gfx.tool.setTool(toolType);
  });
  await page.waitForTimeout(1000);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  // One before it: the same frame stays, where the user moved the view.
  await move(page, () => page.evaluate(() => remove(0)));
  assert.equal(await barText(page), '1 / 2');
  assert((await viewAt(page))[0] > centers[1][0]);
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(300);
  assert.deepEqual(await viewAt(page), centers[2]);
  // The last one.
  await move(page, () => page.evaluate(() => remove(2)));
  assert.equal(await barText(page), '1 / 1');
  assert.deepEqual(await viewAt(page), centers[1]);
});

await check('a presentation ends if the key is never released', async page => {
  {
    await open(page);
    await frames(page);
    // What listens to full screen, without the ones that ended.
    await page.evaluate(() => {
      window.listening = new Set();
      const { addEventListener, removeEventListener } = Document.prototype;
      document.addEventListener = function (type, fn, options) {
        if (type === 'fullscreenchange') {
          listening.add(fn);
          options?.signal?.addEventListener('abort', () =>
            listening.delete(fn)
          );
        }
        return addEventListener.call(this, type, fn, options);
      };
      document.removeEventListener = function (type, fn, options) {
        listening.delete(fn);
        return removeEventListener.call(this, type, fn, options);
      };
    });
    const count = () => page.evaluate(() => listening.size);
    const first = await count();
    await startShow(page, { frames: [1, 2] });
    await page.keyboard.down('Space');
    await page.waitForTimeout(200);
    await leaveFull(page);
    await page.waitForTimeout(500);
    const name = () => page.evaluate(() => gfx.tool.currentToolName$.value);
    assert.equal(await name(), 'default');
    assert.deepEqual(await page.evaluate(() => seen), ['end']);
    await page.keyboard.up('Space');
    await page.waitForTimeout(700);
    assert.equal(await name(), 'default');
    assert.equal(await count(), first);
    // A read-only note ends with the hand tool, which is no pause.
    await page.evaluate(() => (stores.a.readonly = true));
    await page.evaluate(() =>
      gfx.tool.setTool(gfx.tool.currentTool$.peek().constructor)
    );
    for (const isMoved of [false, true]) {
      await startShow(page, { frames: [1, 2] });
      if (isMoved) {
        await page.keyboard.down('Space');
        await page.waitForTimeout(200);
      }
      await leaveFull(page);
      await page.waitForTimeout(500);
      const state = [isMoved, await name(), await count()];
      assert.deepEqual(state, [isMoved, 'pan', first]);
      assert.deepEqual(await page.evaluate(() => seen), ['end']);
      await page.keyboard.up('Space');
      await page.waitForTimeout(500);
    }
  }
});

await check('full screen of another part ends no presentation', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const { requestFullscreen } = Element.prototype;
    Element.prototype.requestFullscreen = () => Promise.reject(new Error('No'));
    const other = document.createElement('div');
    document.body.append(other);
    window.enter = () => requestFullscreen.call(other);
  });
  await startShow(page, { frames: [1, 2] });
  await page.keyboard.press('ArrowRight');
  const around = async () => {
    await page.evaluate(() => enter());
    await page.waitForTimeout(200);
    await leaveFull(page);
    await page.waitForTimeout(600);
  };
  await around();
  await move(page, around, 0);
  assert.equal(await barText(page), '2 / 2');
  assert.deepEqual(await page.evaluate(() => seen), [2]);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => seen.at(-1) === 'end');
});

await check('something on a frame can fill the screen', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const video = document.createElement('div');
    const provider = gfx.std.host.closest('.affine-edgeless-viewport');
    (provider ?? gfx.std.host).append(video);
    window.fill = () => video.requestFullscreen();
    window.isEditorFull = () =>
      !!document.fullscreenElement?.contains(gfx.std.host);
  });
  const enter = async () => {
    await page.evaluate(() => fill());
    await page.waitForTimeout(600);
  };
  const isFull = () => page.evaluate(() => isEditorFull());
  const seen = () => page.evaluate(() => window.seen);
  for (const during of [run => run(), run => move(page, run, 0)]) {
    await startShow(page, { frames: [1, 2] });
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    await during(async () => {
      await enter();
      await leaveFull(page);
      await page.waitForTimeout(600);
    });
    assert.deepEqual([await isFull(), await barText(page)], [true, '2 / 2']);
    assert.deepEqual(await seen(), [2]);
    // The browser can leave both at once, as for a long press of Escape.
    await enter();
    await page.evaluate(async () => {
      while (document.fullscreenElement) {
        await document.exitFullscreen();
      }
    });
    await page.waitForFunction(() => window.seen.at(-1) === 'end');
    assert.deepEqual(await seen(), [2, 'end']);
  }
});

await check(
  'full screen that arrives during a move can be left',
  async page => {
    await open(page);
    await frames(page);
    await page.evaluate(() => {
      const { requestFullscreen } = Element.prototype;
      Element.prototype.requestFullscreen = async function (...args) {
        await new Promise(resolve => setTimeout(resolve, 400));
        return requestFullscreen.apply(this, args);
      };
      window.seen = [];
      canvas.present({ frames: [frames3[1], frames3[2]] }).then(show => {
        window.show = show;
        show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
      });
    });
    await page.waitForFunction(() => window.show);
    await page.keyboard.down('Space');
    await page.waitForFunction(() => document.fullscreenElement);
    await page.waitForTimeout(200);
    await leaveFull(page);
    await page.waitForTimeout(300);
    await page.keyboard.up('Space');
    await page.waitForTimeout(1000);
    assert.deepEqual(
      await page.evaluate(() => [
        gfx.tool.currentToolName$.value,
        !!document.fullscreenElement,
        seen,
      ]),
      ['default', false, ['end']]
    );
  }
);

await check(
  'one presentation after another tells of its own frames',
  async page => {
    await open(page);
    await frames(page);
    // Another one starts while the view is moved.
    await startShow(page, { frames: [2, 1] });
    await page.evaluate(() => (window.first = seen));
    await page.keyboard.down('Space');
    await page.waitForTimeout(200);
    await startShow(page, { frames: [1] });
    await page.keyboard.up('Space');
    await page.waitForTimeout(700);
    assert.deepEqual(await page.evaluate(() => first), ['end']);
    await page.evaluate(() => show.dispose());
    await page.waitForTimeout(700);
    // The end of one starts the next one.
    await startShow(page, { frames: [1, 2] });
    await page.evaluate(() => {
      window.next = [];
      show.onDidChange(async id => {
        if (!id) {
          window.show = await canvas.present({
            frames: [frames3[2], frames3[0], frames3[1]],
          });
          show.onDidChange(id => next.push(id ? frames3.indexOf(id) : 'end'));
        }
      });
    });
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(500);
    await leaveFull(page);
    await page.waitForTimeout(1500);
    assert.equal(await barText(page), '1 / 3');
    assert.deepEqual(await page.evaluate(() => next), []);
    await page.evaluate(() => show.dispose());
  }
);

await check('a frame fits the screen after an early tap', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(() => {
    const { requestFullscreen } = Element.prototype;
    Element.prototype.requestFullscreen = async function (...args) {
      await new Promise(resolve => setTimeout(resolve, 200));
      return requestFullscreen.apply(this, args);
    };
  });
  const zoom = () => page.evaluate(() => canvas.viewport().zoom);
  const begin = () =>
    page.evaluate(async () => {
      window.show = await canvas.present({ frames: [frames3[1], frames3[2]] });
    });
  const isFull = () => page.waitForFunction(() => document.fullscreenElement);
  const taps = {
    none: isFull,
    early: async () => {
      await page.keyboard.down('Space');
      await isFull();
      await page.keyboard.up('Space');
    },
    space: async () => {
      await isFull();
      await page.waitForTimeout(100);
      await page.keyboard.press('Space');
    },
    middle: async () => {
      await isFull();
      await page.waitForTimeout(100);
      await page.mouse.click(400, 300, { button: 'middle' });
    },
  };
  let right;
  for (const [name, tap] of Object.entries(taps)) {
    await begin();
    await tap();
    await page.waitForTimeout(1200);
    right ??= await zoom();
    assert.deepEqual([name, await zoom()], [name, right]);
    await page.evaluate(() => show.dispose());
    await page.waitForFunction(() => !document.fullscreenElement);
    await page.waitForTimeout(600);
  }
});

await check(
  'the keys work again after an embed filled the screen',
  async page => {
    await open(page);
    await frames(page);
    await page.evaluate(() => {
      const { x, y } = gfx.getElementById(frames3[0]).elementBound;
      stores.a.addBlock(
        'affine:embed-html',
        { html: '<p>Hello</p>', xywh: `[${x + 60},${y + 60},200,120]` },
        gfx.surface.id
      );
    });
    await startShow(page, { frames: [0, 1, 2] });
    const { x, y } = await page.evaluate(() => {
      const embed = editor.querySelector(
        'affine-embed-edgeless-html-block, affine-embed-html-block'
      );
      const { left, top, width, height } = embed.getBoundingClientRect();
      return { x: left + width / 2, y: top + height / 2 };
    });
    const isPart = () =>
      page.evaluate(() => !document.fullscreenElement.contains(gfx.std.host));
    await page.mouse.dblclick(x, y);
    await page.waitForTimeout(600);
    assert.equal(await isPart(), true);
    await leaveFull(page);
    await page.waitForTimeout(600);
    assert.equal(await isPart(), false);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
    assert.equal(await barText(page), '2 / 3');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => seen.at(-1) === 'end');
  }
);

await check('the view of a presentation left during a move', async page => {
  await open(page);
  await frames(page);
  for (const button of ['space', 'middle']) {
    for (const wait of [50, 250, 700]) {
      await startShow(page, { frames: [1, 0, 2] });
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(400);
      const { x, y } = await page.evaluate(() => {
        const { left, top } = gfx.viewport;
        return { x: left + 300, y: top + 300 };
      });
      await page.mouse.move(x, y);
      if (button === 'space') {
        await page.keyboard.down('Space');
        await page.waitForTimeout(200);
        await page.mouse.down();
      } else {
        await page.mouse.down({ button: 'middle' });
      }
      await page.mouse.move(x - 40, y, { steps: 4 });
      if (button === 'space') {
        await page.mouse.up();
      }
      await leaveFull(page);
      await page.waitForTimeout(wait);
      if (button === 'space') {
        await page.keyboard.up('Space');
      } else {
        await page.mouse.up({ button: 'middle' });
      }
      await page.waitForTimeout(900);
      const [center] = await viewAt(page);
      assert(Math.abs(center - 2200) < 100, `${button} ${wait}: ${center}`);
      assert.deepEqual(await page.evaluate(() => seen), [0, 2, 'end']);
    }
  }
});

await check('an arrow key counts from the first moment on', async page => {
  await open(page);
  await frames(page);
  await page.evaluate(async () => {
    window.show = await canvas.present({ frames: [frames3[2], frames3[1]] });
    window.seen = [];
    show.onDidChange(id => seen.push(id ? frames3.indexOf(id) : 'end'));
  });
  await page.keyboard.press('ArrowRight');
  await page.waitForTimeout(1000);
  assert.equal(await barText(page), '2 / 2');
  assert.deepEqual(await page.evaluate(() => seen), [1]);
  await page.evaluate(() => show.dispose());
});

await check('a move of the view can be animated', async page => {
  await open(page);
  const move = () =>
    page.evaluate(async () => {
      canvas.setViewport([0, 0], 1);
      const seen = [];
      const sub = canvas.onViewportChange(({ center }) => seen.push(center[0]));
      canvas.setViewport([300, 0], 1, { animate: true });
      // Slow frames make it take longer. Nothing may follow the end.
      for (let i = 0; i < 100 && Math.round(seen.at(-1)) !== 300; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      await new Promise(resolve => setTimeout(resolve, 300));
      sub.dispose();
      return seen;
    });
  const seen = await move();
  assert(seen.length > 3 && seen[0] < 300, String(seen));
  assert.equal(Math.round(seen.at(-1)), 300);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  assert.deepEqual(await move(), [300]);
});

await check(
  'a picture that a plugin opens keeps the double click for itself',
  async page => {
    await open(page);
    const image = await page.evaluate(() => {
      const id = edit(doc =>
        canvas.insertImage(doc, {
          sourceId: 'not-here',
          caption: 'Board',
          size: 1,
          bounds: [-200, -150, 400, 300],
        })
      );
      window.opened = [];
      window.previews = 0;
      canvas.onActivate(id => {
        opened.push(id);
        return window.takes;
      }, 'affine:image');
      return id;
    });
    // The app's own preview listens on the picture itself.
    await page
      .locator('affine-edgeless-image')
      .evaluate(picture =>
        picture.addEventListener('dblclick', () => previews++)
      );
    const at = await client(page, [90, 70]);
    const twice = async takes => {
      await page.evaluate(takes => {
        window.takes = takes;
        opened.length = previews = 0;
      }, takes);
      await page.mouse.dblclick(...at);
      return page.evaluate(() => [opened, previews]);
    };
    assert.deepEqual(await twice(undefined), [[image, image], 1]);
    assert.deepEqual(await twice(true), [[image, image], 0]);
    // The next picture can be an ordinary one.
    assert.deepEqual(await twice(false), [[image, image], 1]);
  }
);

await finish(isWebKit);
