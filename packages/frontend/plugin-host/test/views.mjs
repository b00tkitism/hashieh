// Plugin views, sidebar tabs and menu entries in the built app:
//   yarn affine bundle -p web && node test/views.mjs
//   yarn affine bundle -p mobile && node test/views.mjs --mobile [--webkit]
// BA_ONLY runs only the checks whose name contains it. BA_APPS is the folder
// with the built apps, if not packages/frontend/apps. Failures, and with
// BA_SHOTS all checks, leave a screenshot in TMPDIR.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

import { expect as limited } from '@playwright/test';
import { chromium, devices, webkit } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';

// On a busy computer the app takes longer than five seconds to start.
const expect = limited.configure({ timeout: 20_000 });
const mobile = process.argv.includes('--mobile');
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const root = resolve(
  process.env.BA_APPS ?? resolve(import.meta.dirname, '../../apps'),
  `${mobile ? 'mobile' : 'web'}/dist`
);
const origin = 'https://app.example.test';
const script = await readFile(
  new URL('./fixtures/views.mjs', import.meta.url),
  'utf8'
);
const names = ['alpha', 'beta'];
const plugins = new Map(
  names.map(name => {
    const id = `org.example.${name}`;
    const manifest = {
      id,
      name: name[0].toUpperCase() + name.slice(1),
      version: '1.0.0',
      sdkVersion: '1.0.0',
      tier: 'stable',
      main: 'dist/renderer.js',
      platforms: ['web', 'mobile'],
      capabilities: ['workspace.write', 'storage'],
      activation: [
        'onSlot:doc.sidebar',
        ...(name === 'alpha' ? [`onBlock:${id}:card`] : []),
      ],
      contributes: {
        blockFlavours: name === 'alpha' ? [`${id}:card`] : [],
        slots: [
          { id: `${name}.panel`, slot: 'doc.sidebar', title: `${name} panel` },
          { id: `${name}.settings`, slot: 'settings', title: 'Settings' },
        ],
        views: [
          { id: `${name}.board`, title: `${name} board` },
          {
            id: `${name}.chat`,
            title: `${name} chat`,
            location: 'sidebar',
            keepMounted: true,
          },
          { id: `${name}.list`, title: `${name} list`, location: 'sidebar' },
        ],
        commands: [
          { id: `${name}.one`, title: `${name} one`, menus: ['docs.context'] },
          {
            id: `${name}.write`,
            title: `${name} write`,
            menus: ['doc.menu', 'docs.context'],
            docs: { write: true, multiple: true },
          },
          {
            id: `${name}.many`,
            title: `${name} many`,
            menus: ['docs.context'],
            docs: { multiple: true },
          },
          {
            id: `${name}.export`,
            title: `${name} export`,
            menus: ['app.export'],
          },
          {
            id: `${name}.header`,
            title: `${name} header`,
            menus: ['doc.header'],
          },
          {
            id: `${name}.all`,
            title: `${name} all`,
            menus: ['doc.header', 'doc.menu', 'app.export'],
          },
        ],
      },
    };
    if (process.env.BA_BASELINE) {
      delete manifest.contributes.views;
      manifest.contributes.commands.forEach(command => delete command.docs);
      manifest.activation = ['onStartup'];
    }
    const files = {
      'affine-plugin.json': JSON.stringify(manifest),
      // A plugin with a block needs a reload when it is turned off. The other
      // one has none, and stops at once.
      'dist/renderer.js':
        `const ID = '${id}';\n` +
        (name === 'alpha'
          ? script
          : script.replace('export function configure', 'function configure')),
    };
    return [id, { files, entry: catalogEntry(id, files) }];
  })
);
async function sidebarPackages() {
  const renderer = await readFile(
    new URL('./fixtures/sidebar-lifecycle.mjs', import.meta.url),
    'utf8'
  );
  return new Map(
    names.map(name => {
      const id = 'org.example.' + name;
      const manifest = {
        id,
        name,
        version: '1.0.0',
        sdkVersion: '1.1.0',
        tier: 'stable',
        main: 'dist/renderer.js',
        platforms: ['web', 'mobile'],
        activation: ['onStartup'],
        contributes: {
          slots: [
            {
              id: name + '.tools',
              slot: 'app.sidebar',
              title: name + ' tools',
            },
          ],
        },
      };
      const files = {
        'affine-plugin.json': JSON.stringify(manifest),
        [manifest.main]: renderer,
      };
      return [id, { files, entry: catalogEntry(id, files) }];
    })
  );
}

const browser = await engine.launch();
const only = process.env.BA_ONLY ?? '';
const failures = [];
const loadedProfile = new WeakSet();
const isProfile = request =>
  /\/workspace-profile-[^/]+\.worker\.js$/.test(
    new URL(request.url()).pathname
  );

async function serve(context, answer, available, catalog) {
  await context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    const { pathname } = url;
    if (url.origin !== origin) {
      return route.abort();
    }
    const own = await answer?.(url, route.request());
    if (own) {
      return route.fulfill(own);
    }
    if (pathname === '/api/auth/session') {
      return route.fulfill({ json: { user: null } });
    }
    if (pathname === '/plugins/index.json') {
      return route.fulfill({ json: catalog });
    }
    const [, folder, id, ...rest] = pathname.split('/');
    if (folder === 'plugins') {
      const body = available.get(id)?.files[rest.join('/')];
      return body === undefined
        ? route.fulfill({ status: 404 })
        : route.fulfill({
            contentType: pathname.endsWith('.js')
              ? 'text/javascript'
              : 'application/json',
            body,
          });
    }
    if (pathname.startsWith('/api/') || pathname === '/graphql') {
      return route.fulfill({ status: 404 });
    }
    const file = resolve(
      root,
      /\.\w+$/.test(pathname) &&
        extname(pathname) &&
        !folder.includes('workspace')
        ? '.' + pathname
        : 'index.html'
    );
    if (!file.startsWith(root + sep)) {
      return route.abort();
    }
    return route
      .fulfill({ path: file })
      .catch(() => route.fulfill({ status: 404 }));
  });
}

const shoot = (page, name) =>
  process.env.TMPDIR &&
  page
    .screenshot({
      path: resolve(
        process.env.TMPDIR,
        `vp-${mobile ? 'mobile-' : ''}${name.replaceAll(/\W+/g, '-')}.png`
      ),
    })
    .catch(console.error);

async function check(
  name,
  run,
  {
    enabled = names,
    answer,
    start = origin,
    account = 'local',
    toolbars = false,
  } = {}
) {
  if (!name.includes(only)) {
    return;
  }
  const context = await browser.newContext(
    mobile
      ? devices[engine === webkit ? 'iPhone 14' : 'Pixel 5']
      : { viewport: { width: 1280, height: 800 } }
  );
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  const errors = [];
  if (mobile && engine === webkit) {
    page.on('requestfinished', request => {
      if (isProfile(request)) loadedProfile.add(page);
    });
  }
  page.on('pageerror', error => errors.push(error.message));
  const messages = [];
  page.on('console', message => {
    if (/plugin|org\.example/i.test(message.text())) {
      messages.push(message.text().slice(0, 500));
    }
  });
  try {
    const available = toolbars ? await sidebarPackages() : plugins;
    const catalog = [...available.values()].map(({ entry }) => entry);
    await serve(context, answer, available, catalog);
    await context.addInitScript(
      ({ approvals, origin, account }) => {
        if (
          localStorage.getItem(
            `extensions:${account}:affine:trusted-plugin-server`
          )
        ) {
          return;
        }
        localStorage.setItem('app_config', '{"onBoarding":false}');
        localStorage.setItem('disableSharedWorker', 'true');
        localStorage.setItem(
          `extensions:${account}:affine:trusted-plugin-server`,
          origin
        );
        for (const [id, approval] of approvals) {
          localStorage.setItem(`extensions:${account}:enabled:${id}`, approval);
        }
      },
      {
        origin,
        account,
        approvals: catalog
          .filter(({ id }) => enabled.includes(id.split('.').at(-1)))
          .map(entry => [entry.id, savedApproval(origin, entry)]),
      }
    );
    await page.goto(typeof start === 'function' ? start() : start);
    await run(page, context);
    assert.deepEqual(errors, []);
    if (process.env.BA_SHOTS) {
      await shoot(page, name);
    }
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error.stack, errors, messages);
    console.error(
      await page
        .evaluate(() => [location.href, window.viewLog?.slice(-20)])
        .catch(String)
    );
    await shoot(page, name);
  } finally {
    await context.close();
  }
}

const panel = (page, id) => page.locator(`[data-panel="${id}"]`);
const logged = (page, id) =>
  page.evaluate(
    id =>
      (window.viewLog ?? [])
        .filter(line => line.startsWith(id + ':'))
        .map(line => line.slice(id.length + 1)),
    id
  );
const openNote = async page => {
  await page
    .locator('affine-page-root, affine-edgeless-root')
    .first()
    .waitFor();
};
const openSidebar = async page => {
  await page.getByTestId('right-sidebar-toggle').first().click();
};

/** The last button must be reachable by scrolling, as a user would. */
async function reachLast(page, id) {
  const button = panel(page, id).getByText(`${id} last`);
  await button.waitFor({ state: 'attached' });
  await panel(page, id).hover({ position: { x: 20, y: 60 } });
  await page.mouse.wheel(0, 5000);
  await expect(button).toBeInViewport();
  await button.click({ timeout: 5000 });
  assert.equal((await logged(page, id)).filter(e => e === 'click').length, 1);
}

/** The plugin's parameters, as the view got them. */
const shown = async (page, id) =>
  JSON.parse(await panel(page, id).locator('p').textContent());
const tab = (page, name) => page.getByRole('radio', { name, exact: true });
const notice = page => page.getByTestId('plugin-view-notice');
const boardPath = name => `/plugin/org.example.${name}/${name}.board`;
/** Open a view from plugin code, which has to be running. */
const open = (page, name, id, options) =>
  page.evaluate(
    ([name, id, options]) => {
      try {
        window.viewContexts[name].ui.views.open(id, options);
        return 'opened';
      } catch (error) {
        return error.code;
      }
    },
    [name, id, options]
  );
/** Go to an address in this workspace without leaving the app. */
const workspaceUrl = page => page.url().match(/^.*?\/workspace\/[^/]+/)[0];
const newNote = async page => {
  const before = page.url();
  await page.getByTestId('sidebar-new-page-button').click();
  await page.waitForURL(url => String(url) !== before);
  await openNote(page);
};
/** Start the plugins the way a user does, and wait for their API. */
async function startFromSidebar(page) {
  await openNote(page);
  await openSidebar(page);
  await tab(page, 'alpha panel').click();
  await panel(page, 'alpha.panel').waitFor();
}
/** Put text with these attributes at the start of the open note. */
const addText = (page, text, attributes) =>
  page.evaluate(
    ([text, attributes]) => {
      const { docs } = window.currentWorkspace.docCollection;
      const doc = docs.get(location.pathname.split('/')[3]).spaceDoc;
      const paragraph = [...doc.getMap('blocks').values()].find(
        block => block.get('sys:flavour') === 'affine:paragraph'
      );
      paragraph.get('prop:text').insert(0, text, attributes);
    },
    [text, attributes]
  );
/** A link to a view, as a user pastes it into a note. */
async function addViewLink(page, word) {
  const path = `${boardPath('alpha')}?p.word=${word}`;
  await addText(page, 'My board', { link: workspaceUrl(page) + path });
  return page.getByRole('link', { name: 'My board' });
}
const preview = page => page.getByTestId('peek-view-modal');
/** Make a new note and show this one from there, over the page. */
async function openPreview(page, pageId) {
  await newNote(page);
  await addText(page, ' ', { reference: { type: 'LinkedPage', pageId } });
  await page.locator('affine-reference').click({ modifiers: ['Shift'] });
  await preview(page).locator('affine-page-root').waitFor();
}
/** Put a link in a plugin's own interface. It shows what its code sees. */
const addOwnLink = (page, id, url, how, then) =>
  panel(page, id).evaluate(
    (el, [url, how, then]) => {
      const link = Object.assign(document.createElement('a'), {
        href: url,
        target: '_blank',
        textContent: 'Own link',
      });
      const handler = event => {
        window.ownClicks = (window.ownClicks ?? 0) + 1;
        event[how]?.();
      };
      // React and others listen further up.
      window.endOwnLink?.abort();
      const { signal } = (window.endOwnLink = new AbortController());
      const target = how === 'preventDefault' ? el : link;
      target.addEventListener('click', handler, { signal });
      if (then) {
        // Other code on the same link, such as a library.
        link.addEventListener('click', event => event[then]());
      }
      el.querySelector('a')?.remove();
      el.prepend(link);
    },
    [url, how, then]
  );
const ownLink = page => page.getByRole('link', { name: 'Own link' });
/** From now on, the commands of plugins show this view at once. */
const openByCommand = (page, id) =>
  page.evaluate(id => {
    window.onMenuCall = ctx => {
      try {
        ctx.ui.views.open(id);
        window.menuResult = 'opened';
      } catch (error) {
        window.menuResult = error.code;
      }
    };
  }, id);
const menuResult = page => page.evaluate(() => window.menuResult);
const menuCalls = page => page.evaluate(() => window.menuCalls ?? []);
const entry = (page, id) => page.getByTestId(`plugin-menu-${id}`);

async function sidebarOwners(page) {
  const toolbar = name =>
    page.getByRole('toolbar', { name: name + ' tools', exact: true });
  const beta = toolbar('beta'),
    alpha = toolbar('alpha');
  const order = () =>
    page
      .getByRole('toolbar', { name: /^(alpha|beta) tools$/ })
      .evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')));
  const inspect = name =>
    page.evaluate(name => {
      const { mounted, disposed, languages, actions, restores } =
        window.sidebarProbes[name];
      return { mounted, disposed, languages, actions, restores };
    }, name);
  const locale = async lang => {
    await page.evaluate(lang => {
      document.documentElement.lang = lang;
      document.documentElement.dir = lang === 'fa' ? 'rtl' : 'ltr';
    }, lang);
    await expect(alpha).toHaveAttribute('dir', lang === 'fa' ? 'rtl' : 'ltr');
  };
  const use = async (group, fa) => {
    const mark = group.getByRole('button', { name: fa ? 'ثبت' : 'Mark' });
    const back = group.getByRole('button', { name: fa ? 'بازگشت' : 'Return' });
    if (mobile) {
      await mark.tap();
      await back.tap();
    } else {
      await mark.press('Enter');
      await page.keyboard.press(fa ? 'ArrowLeft' : 'ArrowRight');
      await expect(back).toBeFocused();
      await page.keyboard.press('Enter');
    }
    await expect(mark).toBeFocused();
  };
  await expect(alpha).toBeVisible();
  await expect(beta).toBeVisible();
  const initial = await order();
  assert.deepEqual(initial.toSorted(), ['alpha tools', 'beta tools']);
  await use(beta, false);
  assert.deepEqual((await inspect('beta')).restores, [true]);
  if (!mobile) await newNote(page);
  await locale('fa');
  await expect(beta).toHaveAttribute('dir', 'rtl');
  assert.deepEqual(await order(), initial);
  await use(alpha, true);
  const before = await inspect('alpha');
  assert.deepEqual(before.restores, [true]);
  await page.evaluate(() => window.sidebarProbes.beta.stop());
  await expect(beta).toHaveCount(0);
  const stopped = await inspect('beta');
  assert.equal(stopped.disposed, stopped.mounted);
  await page.evaluate(() => window.sidebarProbes.beta.probeDetached());
  await locale('en');
  await use(alpha, false);
  const after = await inspect('alpha');
  assert.equal(after.actions, before.actions + 1);
  assert.deepEqual(after.restores, [true, true]);
  assert.equal(after.mounted, before.mounted);
  assert.equal(after.disposed, before.disposed);
  assert.equal(after.languages, before.languages + 1);
  assert.deepEqual(await inspect('beta'), stopped);
}

async function nestedView(page, context) {
  const href = await page.evaluate(async () => {
    const ctx = window.viewContexts.alpha;
    if (!ctx.env.supports('view-routes'))
      throw new Error('view-routes unavailable');
    const link = ctx.ui.views.link('alpha.board', {
      path: ['sample', 'ردیف ۱'],
      params: { filter: 'day + night' },
    });
    const doc = await ctx.docs.current();
    const row = doc
      .blocks()
      .find(block => block.flavour === 'affine:paragraph');
    const text = 'Nested sample';
    doc.transact(() => {
      doc.replaceText(row.id, 0, 0, text);
      doc.formatText(row.id, 0, text.length, { link });
    });
    return link;
  });
  const link = page.getByRole('link', { name: 'Nested sample' });
  if (mobile) await link.tap();
  else await link.click();
  const board = panel(page, 'alpha.board');
  const path = async () => (await shown(page, 'alpha.board')).route.path;
  const first = ['sample', 'ردیف ۱'];
  await expect(board).toBeVisible();
  await expect
    .poll(() => new URL(page.url()).pathname)
    .toBe(new URL(href).pathname);
  assert.deepEqual(await path(), first);
  assert.equal((await shown(page, 'alpha.board')).params.filter, 'day + night');
  await page.reload();
  await expect(board).toBeVisible();
  assert.deepEqual(await path(), first);
  await board.evaluate(el => {
    el.view.unsavedWork('Pending edit');
  });
  const change = () =>
    board.evaluate(el =>
      el.view.setRoute({ path: ['sample', 'child'] }, { history: 'push' })
    );
  const prompts = [];
  page.once('dialog', async dialog => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await change();
  assert.match(prompts[0], /Pending edit/);
  assert.deepEqual(await path(), first);
  page.once('dialog', dialog => dialog.accept());
  await change();
  await expect.poll(path).toEqual(['sample', 'child']);
  if (mobile) {
    const header = page.getByTestId('page-header-back');
    await board.evaluate(el => {
      el.view.unsavedWork('Child draft');
    });
    const current = page.url();
    const [message] = await Promise.all([
      page.waitForEvent('dialog').then(async prompt => {
        await prompt.dismiss();
        return prompt.message();
      }),
      header.tap(),
    ]);
    assert.match(message, /Child draft/);
    await expect(page).toHaveURL(current);
    assert.deepEqual(await path(), ['sample', 'child']);
    page.once('dialog', dialog => dialog.accept());
    await header.tap();
  } else await page.goBack();
  await expect.poll(path).toEqual(first);
  await page.goForward();
  await expect.poll(path).toEqual(['sample', 'child']);
  await board.evaluate(el => {
    el.view.setTitle('Restricted item');
    el.route.unavailable();
  });
  await expect(board).toHaveCount(0);
  await expect(notice(page)).toBeVisible();
  await expect(page).not.toHaveTitle(/Restricted item/);
  await notice(page).getByRole('button', { name: 'Retry' }).click();
  await expect(board).toBeVisible();
  assert.deepEqual(await path(), ['sample', 'child']);
  assert.equal(context.pages().length, 1);
  if (!mobile) {
    // The browser can render a real workbench split. Only desktop presents
    // that choice in its UI. Reopen this address in the adjacent pane.
    await page.evaluate(() => {
      const { workbench } = window;
      const { pathname, search } = workbench.activeView$.value.history.location;
      workbench.open({ pathname, search }, { at: 'beside' });
      workbench.active(1);
    });
    const paths = () => board.evaluateAll(all => all.map(el => el.route.path));
    const child = ['sample', 'child'];
    await expect.poll(paths).toEqual([child, child]);
    await board.nth(1).evaluate(el => el.view.setRoute({ path: ['other'] }));
    await expect.poll(paths).toEqual([child, ['other']]);
    await board.nth(1).evaluate(el => {
      el.view.unsavedWork('Split edit');
    });
    const close = () =>
      page.evaluate(() => {
        const { workbench } = window;
        workbench.close(workbench.views$.value[1]);
      });
    const [message] = await Promise.all([
      page.waitForEvent('dialog').then(async prompt => {
        await prompt.dismiss();
        return prompt.message();
      }),
      close(),
    ]);
    assert.match(message, /Split edit/);
    await expect.poll(paths).toEqual([child, ['other']]);
    page.once('dialog', dialog => dialog.accept());
    await close();
    await expect.poll(paths).toEqual([child]);
  }
}

if (!mobile) {
  await check(
    'Z01 two sidebar owners retain keyboard focus across direction and unload',
    async page => {
      await openNote(page);
      await sidebarOwners(page);
    },
    { toolbars: true }
  );
  await check(
    'Z06 nested workspace links, drafts, history and denial',
    async (page, context) => {
      await startFromSidebar(page);
      await page.getByTestId('right-sidebar-close').click();
      await nestedView(page, context);
    }
  );
  await check('a tall sidebar panel scrolls to its last button', async page => {
    await openNote(page);
    await openSidebar(page);
    if (process.env.BA_BASELINE) {
      await page.getByTestId('sidebar-tab-plugins').click();
    } else {
      await page.getByRole('radio', { name: 'alpha panel' }).click();
    }
    await reachLast(page, 'alpha.panel');
  });

  await check(
    'each plugin has named tabs after those of AFFiNE',
    async page => {
      await openNote(page);
      await openSidebar(page);
      // The sidebar opens where it did without plugins.
      await expect(tab(page, 'alpha panel')).toBeVisible();
      const tabs = await page
        .getByRole('radio')
        .evaluateAll(all =>
          all
            .filter(el => el.closest('[data-testid=header]'))
            .map(el => [el.getAttribute('aria-label'), el.ariaChecked])
        );
      assert.deepEqual(
        tabs.slice(-6).map(([name]) => name),
        names.flatMap(name => [`${name} panel`, `${name} chat`, `${name} list`])
      );
      assert(!tabs.slice(-6).some(([, checked]) => checked === 'true'));
      assert.deepEqual(await logged(page, 'alpha.panel'), []);
      await tab(page, 'beta panel').click();
      await panel(page, 'beta.panel').waitFor();
      assert.equal(await panel(page, 'alpha.panel').count(), 0);
    }
  );

  await check(
    'a draft and a stream survive tabs, notes and closing',
    async page => {
      await openNote(page);
      await openSidebar(page);
      await tab(page, 'alpha chat').click();
      const chat = panel(page, 'alpha.chat');
      await chat.locator('input').fill('draft');
      const first = (await shown(page, 'alpha.chat')).docId;
      assert(first);
      const ticks = async () =>
        Number(await chat.locator('output').textContent());

      await tab(page, 'beta list').click();
      await panel(page, 'beta.list').waitFor();
      const before = await ticks();
      await expect.poll(ticks).toBeGreaterThan(before);
      await tab(page, 'alpha chat').click();
      await expect(chat).toBeVisible();

      await newNote(page);
      await expect
        .poll(async () => (await shown(page, 'alpha.chat')).docId)
        .not.toBe(first);
      await expect(chat.locator('input')).toHaveValue('draft');
      await page.getByTestId('right-sidebar-close').click();
      await expect(chat).not.toBeVisible();
      await openSidebar(page);
      await expect(chat).toBeVisible();
      await expect(chat.locator('input')).toHaveValue('draft');

      const events = await logged(page, 'alpha.chat');
      assert.equal(events.filter(event => event === 'mount').length, 1);
      assert(!events.includes('dispose'));
      assert.deepEqual(
        events.filter(event => event === 'visible' || event === 'hidden'),
        ['hidden', 'visible', 'hidden', 'visible']
      );
      // This one did not ask to stay.
      const list = await logged(page, 'beta.list');
      assert.deepEqual(list.slice(-2).sort(), ['abort', 'dispose']);
    }
  );

  await check('plugin code opens and names a sidebar view', async page => {
    await startFromSidebar(page);
    assert.equal(
      await open(page, 'beta', 'beta.chat', { params: { room: 'a' } }),
      'opened'
    );
    await panel(page, 'beta.chat').waitFor();
    assert.deepEqual((await shown(page, 'beta.chat')).params, { room: 'a' });
    await panel(page, 'beta.chat').evaluate(el => el.view.setTitle('Room a'));
    await expect(tab(page, 'Room a')).toBeVisible();
    // No parameters: it keeps those it has.
    await tab(page, 'alpha list').click();
    assert.equal(await open(page, 'beta', 'beta.chat'), 'opened');
    await expect(panel(page, 'beta.chat')).toBeVisible();
    assert.deepEqual((await shown(page, 'beta.chat')).params, { room: 'a' });
    assert.equal(await open(page, 'beta', 'alpha.chat'), 'invalid');
    assert.equal(
      await open(page, 'beta', 'beta.chat', { params: { n: 1 } }),
      'invalid'
    );
    assert.equal(
      await open(page, 'beta', 'beta.board', {
        params: { n: 'x'.repeat(5000) },
      }),
      'limit'
    );
  });

  await check('a page opens, reloads and goes back and forward', async page => {
    await startFromSidebar(page);
    const note = page.url();
    assert.equal(
      await open(page, 'alpha', 'alpha.board', { params: { word: 'ä b&c' } }),
      'opened'
    );
    const board = panel(page, 'alpha.board');
    await board.waitFor();
    assert(new URL(page.url()).pathname.endsWith(boardPath('alpha')));
    assert.deepEqual((await shown(page, 'alpha.board')).params, {
      word: 'ä b&c',
    });
    assert.equal((await shown(page, 'alpha.board')).docId, undefined);
    await reachLast(page, 'alpha.board');

    await board.locator('input').fill('draft');
    await board.evaluate(el => {
      el.view.setTitle('My words');
      el.view.setParams({ word: 'two' }, { history: 'push' });
    });
    await expect
      .poll(async () => (await shown(page, 'alpha.board')).params)
      .toEqual({ word: 'two' });
    await expect(board.locator('input')).toHaveValue('draft');
    await expect(page).toHaveTitle(/My words/);
    await board.evaluate(el => el.view.setParams({ word: 'three' }));
    await expect
      .poll(async () => (await shown(page, 'alpha.board')).params)
      .toEqual({ word: 'three' });

    await page.reload();
    await board.waitFor();
    assert.deepEqual((await shown(page, 'alpha.board')).params, {
      word: 'three',
    });
    await page.goBack();
    await expect
      .poll(async () => (await shown(page, 'alpha.board')).params)
      .toEqual({ word: 'ä b&c' });
    await page.goBack();
    await page.waitForURL(url => url.pathname === new URL(note).pathname);
    await openNote(page);
    assert.equal(await board.count(), 0);
    await page.goForward();
    await board.waitFor();
    assert.deepEqual((await shown(page, 'alpha.board')).params, {
      word: 'ä b&c',
    });
  });

  await check('a page opens in a new browser tab', async (page, context) => {
    await startFromSidebar(page);
    const [opened] = await Promise.all([
      context.waitForEvent('page'),
      open(page, 'alpha', 'alpha.board', {
        params: { word: 'new' },
        at: 'new-tab',
      }),
    ]);
    await panel(opened, 'alpha.board').waitFor();
    assert.deepEqual((await shown(opened, 'alpha.board')).params, {
      word: 'new',
    });
    assert.equal(await panel(page, 'alpha.board').count(), 0);
  });

  await check('a link in a note opens its page', async (page, context) => {
    await openNote(page);
    const note = page.url();
    const link = await addViewLink(page, 'two');
    await link.click();
    const board = panel(page, 'alpha.board');
    await board.waitFor();
    assert(new URL(page.url()).pathname.endsWith(boardPath('alpha')));
    assert.deepEqual((await shown(page, 'alpha.board')).params, {
      word: 'two',
    });
    // It stayed in this tab, and Back leads to the note.
    assert.equal(context.pages().length, 1);
    await page.goBack();
    await page.waitForURL(url => url.pathname === new URL(note).pathname);
    for (const options of [{ button: 'middle' }, { modifiers: ['Control'] }]) {
      const [opened] = await Promise.all([
        context.waitForEvent('page'),
        link.click(options),
      ]);
      await panel(opened, 'alpha.board').waitFor();
      assert.equal(await board.count(), 0);
      await opened.close();
      assert.equal(context.pages().length, 1);
    }
    await openPreview(page, note.split('/').pop());
    await preview(page).getByRole('link', { name: 'My board' }).click();
    await expect(board).toBeVisible();
    await expect(preview(page)).toHaveCount(0);
  });

  await check('a sidebar view opens only where it can be seen', async page => {
    await startFromSidebar(page);
    const first = page.url();
    const chat = panel(page, 'beta.chat');
    const openChat = room =>
      open(page, 'beta', 'beta.chat', room && { params: { room } });
    // Another pane is in use, and it has no note. Browsers have no command for
    // a split view, but they draw one.
    await page.evaluate(() => window.workbench.open('/all', { at: 'beside' }));
    await expect(page.locator('affine-page-root')).toHaveCount(2);
    await page.getByTestId('all-pages').click();
    await expect(page.getByTestId('doc-list-item').first()).toBeVisible();
    await expect(page.locator('affine-page-root')).toHaveCount(1);
    await expect.poll(() => openChat('hidden')).toBe('unavailable');
    assert.equal(await chat.count(), 0);
    await page.evaluate(() => {
      const { workbench } = window;
      workbench.closeOthers(workbench.activeView$.value);
    });

    // A preview of another note covers the sidebar.
    await openPreview(page, first.split('/').pop());
    await expect.poll(() => openChat('hidden')).toBe('unavailable');
    await page.keyboard.press('Escape');
    await expect(preview(page)).toHaveCount(0);
    await expect.poll(() => openChat()).toBe('opened');
    await expect(chat).toBeVisible();
    // The refused calls changed nothing.
    assert.deepEqual((await shown(page, 'beta.chat')).params, {});

    // A page takes the place of the preview.
    await openPreview(page, first.split('/').pop());
    assert.equal(await open(page, 'beta', 'beta.board'), 'opened');
    await expect(preview(page)).toHaveCount(0);
    await expect(panel(page, 'beta.board')).toBeVisible();
  });

  await check('views open in front of the settings', async (page, context) => {
    await startFromSidebar(page);
    const note = new URL(page.url()).pathname;
    const docId = note.split('/').pop();
    const dialog = page.getByRole('dialog');
    const board = panel(page, 'alpha.board');
    const chat = panel(page, 'alpha.chat');
    const openSettings = async () => {
      await page.getByTestId('settings-modal-trigger').click();
      await page.getByTestId('plugin-settings-org.example.alpha').click();
      await expect(panel(page, 'alpha.settings')).toBeVisible();
    };
    const back = async () => {
      await page.goBack();
      await page.waitForURL(url => url.pathname === note);
      await openNote(page);
    };
    await openSettings();
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(dialog).toHaveCount(0);
    await board.getByText('alpha.board last').click();
    await back();

    await openSettings();
    const params = { room: 'a' };
    assert.equal(await open(page, 'alpha', 'alpha.chat', { params }), 'opened');
    await expect(dialog).toHaveCount(0);
    await chat.getByText('alpha.chat last').click();

    await openSettings();
    const url = workspaceUrl(page) + boardPath('alpha');
    await addOwnLink(page, 'alpha.settings', url);
    await ownLink(page).click();
    await expect(dialog).toHaveCount(0);
    await board.getByText('alpha.board last').click();
    assert.equal(context.pages().length, 1);

    // The properties of a note can hold links, too.
    await back();
    await page.getByTestId('header-dropDownButton').first().click();
    await page.getByTestId('editor-option-menu-info').click();
    await expect(dialog).toBeVisible();
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(dialog).toHaveCount(0);
    await board.getByText('alpha.board last').click();

    // A note that plugin code opens.
    await openSettings();
    await page.evaluate(id => {
      const { docs, workspaces } = window.viewContexts.alpha;
      docs.open(workspaces.current, id);
    }, docId);
    await expect(dialog).toHaveCount(0);
    await openNote(page);
  });

  await check('a dialog that waits for an answer stays', async page => {
    await startFromSidebar(page);
    const note = page.url();
    const dialog = page.getByRole('dialog');
    const chat = panel(page, 'alpha.chat');
    const refused = async () => {
      await expect(dialog).toBeVisible();
      for (const id of ['alpha.board', 'alpha.chat']) {
        const params = { room: 'hidden' };
        assert.equal(await open(page, 'alpha', id, { params }), 'unavailable');
      }
      await expect(dialog).toBeVisible();
      assert.equal(page.url(), note);
      assert.equal(await chat.count(), 0);
    };
    await page.getByTestId('slider-bar-import-button').click();
    await refused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Only the component that asks knows about this one.
    await page.getByTestId('header-dropDownButton').first().click();
    await page.getByTestId('editor-option-menu-delete').click();
    await refused();
    // It takes a moment to fade out, but the user has answered.
    const answered = await page.evaluate(async () => {
      document.querySelector('[data-testid="confirm-modal-cancel"]').click();
      await new Promise(done => setTimeout(done));
      try {
        window.viewContexts.beta.ui.views.open('beta.list');
        return 'opened';
      } catch (error) {
        return error.code;
      }
    });
    assert.equal(answered, 'opened');
    await expect(dialog).toHaveCount(0);

    // Above the settings, which would close by themselves.
    await page.getByTestId('settings-modal-trigger').click();
    await page.getByTestId('workspace-setting:preference').click();
    await page.getByTestId('delete-workspace-button').click();
    await expect(page.getByTestId('delete-workspace-input')).toBeVisible();
    for (const id of ['alpha.board', 'alpha.chat']) {
      assert.equal(await open(page, 'alpha', id), 'unavailable');
    }
    await expect(page.getByTestId('delete-workspace-input')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('delete-workspace-input')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // A plugin's own.
    await page.evaluate(() => {
      window.ownPanel = window.viewContexts.alpha.ui.openPanel('Mine', () => ({
        dispose() {},
      }));
    });
    await refused();
    await page.evaluate(() => window.ownPanel.close());
    assert.equal(await open(page, 'alpha', 'alpha.chat'), 'opened');
    await expect(chat).toBeVisible();
    assert.deepEqual((await shown(page, 'alpha.chat')).params, {});
  });

  await check('views open in front of the command palette', async page => {
    await startFromSidebar(page);
    const note = page.url();
    const palette = page.locator('[cmdk-root]');
    const openPalette = async () => {
      await page.keyboard.press('ControlOrMeta+k');
      await expect(palette).toBeVisible();
    };
    await openPalette();
    assert.equal(await open(page, 'alpha', 'alpha.chat'), 'opened');
    await expect(palette).toHaveCount(0);
    await panel(page, 'alpha.chat').getByText('alpha.chat last').click();
    await openPalette();
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(palette).toHaveCount(0);
    const last = panel(page, 'alpha.board').getByText('alpha.board last');
    await last.click();
    await page.goBack();
    await page.waitForURL(note);
    await openNote(page);

    // The palette is still open while a command from it runs.
    await openByCommand(page, 'alpha.board');
    await openPalette();
    await palette.locator('input').fill('alpha all');
    await palette.getByText('alpha all', { exact: true }).click();
    await expect.poll(() => menuResult(page)).toBe('opened');
    await expect(palette).toHaveCount(0);
    await last.click();
  });

  await check('each pane of a split view has its own tabs', async page => {
    await startFromSidebar(page);
    const chats = page.locator('[data-panel="beta.chat"]');
    const front = chats.filter({ visible: true });
    const state = () =>
      chats.evaluateAll(all =>
        all.map(el => [
          JSON.parse(el.querySelector('p').textContent).params.room,
          el.view.visible,
        ])
      );
    const room = room => open(page, 'beta', 'beta.chat', { params: { room } });
    const activate = index =>
      page.evaluate(index => window.workbench.active(index), index);
    assert.equal(await room('a'), 'opened');
    await front.evaluate(el => el.view.setTitle('Room a'));
    await expect.poll(state).toEqual([['a', true]]);

    await page.evaluate(() => {
      const { docCollection } = window.currentWorkspace;
      const other = [...docCollection.docs.keys()].find(
        id => !location.pathname.includes(id)
      );
      window.workbench.open(`/${other ?? 'all'}`, { at: 'beside' });
      window.workbench.active(1);
    });
    await expect.poll(state).toEqual([['a', false]]);
    assert.equal((await logged(page, 'beta.chat')).at(-1), 'hidden');

    // The other pane shows a note as well.
    await page.getByTestId('sidebar-new-page-button').click();
    await expect.poll(() => room('b')).toBe('opened');
    await expect.poll(state).toEqual([
      ['a', false],
      ['b', true],
    ]);
    await expect(tab(page, 'Room a')).toHaveCount(0);
    await expect(tab(page, 'beta chat')).toBeVisible();
    await activate(0);
    await expect.poll(state).toEqual([
      ['a', true],
      ['b', false],
    ]);
    // Closing a pane ends its view, and not the title of the other one.
    await page.evaluate(() => {
      const { workbench } = window;
      workbench.close(workbench.views$.value[1]);
    });
    await expect.poll(state).toEqual([['a', true]]);
    await expect(tab(page, 'Room a')).toBeVisible();
  });

  await check('a plugin can handle its own links', async (page, context) => {
    await startFromSidebar(page);
    const note = page.url();
    const url = workspaceUrl(page) + boardPath('alpha');
    const clicks = () => page.evaluate(() => window.ownClicks);
    await addOwnLink(page, 'alpha.panel', url, 'preventDefault');
    const board = panel(page, 'alpha.board');
    const stays = async count => {
      await ownLink(page).click();
      assert.equal(await clicks(), count);
      // Time for a page or tab that should not come.
      await page.waitForTimeout(500);
      assert.equal(page.url(), note);
      assert.equal(context.pages().length, 1);
    };
    await stays(1);
    // Two listeners on the link: the first only keeps the click to itself.
    await addOwnLink(
      page,
      'alpha.panel',
      url,
      'stopPropagation',
      'preventDefault'
    );
    await stays(2);
    // Code that listens on the window, and came later than the app.
    await addOwnLink(page, 'alpha.panel', url);
    await page.evaluate(() =>
      window.addEventListener('click', event => event.preventDefault(), {
        once: true,
      })
    );
    await stays(3);

    // These keep the click to themselves, but do not follow the link.
    let count = 3;
    for (const how of ['stopPropagation', 'stopImmediatePropagation']) {
      await addOwnLink(page, 'alpha.panel', url, how);
      await ownLink(page).click();
      await expect(board).toBeVisible();
      assert.equal(await clicks(), ++count);
      assert.equal(context.pages().length, 1);
      await page.goBack();
      await page.waitForURL(note);
      await panel(page, 'alpha.panel').waitFor();
    }
  });

  await check('links to pages of AFFiNE stay in this tab', async page => {
    await openNote(page);
    const base = workspaceUrl(page);
    for (const path of ['chat', 'journals']) {
      await newNote(page);
      await addText(page, 'My page', { link: `${base}/${path}` });
      await page.getByRole('link', { name: 'My page' }).click();
      await page.waitForURL(url => url.pathname.endsWith(`/${path}`));
    }
  });

  await check('a narrow header lists each command once', async page => {
    await openNote(page);
    await page.setViewportSize({ width: 900, height: 800 });
    await openSidebar(page);
    await expect(entry(page, 'alpha.header')).toHaveCount(0);
    await page.getByTestId('header-dropDownButton').first().click();
    await expect(entry(page, 'alpha.header')).toBeVisible();
    await expect(entry(page, 'alpha.write')).toBeVisible();
    await expect(entry(page, 'alpha.all')).toHaveCount(1);
    await entry(page, 'alpha.all').click();
    await expect
      .poll(async () => (await menuCalls(page))[0]?.[1].menu)
      .toBe('doc.menu');
  });

  await check('a page says why it has nothing to show', async page => {
    await startFromSidebar(page);
    const base = workspaceUrl(page);
    await page.goto(base + '/plugin/org.example.none/none.board');
    await expect(notice(page)).toContainText('org.example.none');
    await page.goto(base + '/plugin/org.example.alpha/alpha.none');
    await expect(notice(page)).toBeVisible();
    // A sidebar view has no page.
    await page.goto(base + '/plugin/org.example.alpha/alpha.chat');
    await expect(notice(page)).toBeVisible();
    assert.equal(await panel(page, 'alpha.chat').count(), 0);
    await notice(page).getByRole('button').click();
    await expect(page.getByRole('dialog')).toContainText('Alpha');
  });

  await check(
    'a page of a plugin that is off says so',
    async page => {
      await openNote(page);
      await openSidebar(page);
      await expect(tab(page, 'alpha panel')).toBeVisible();
      assert.equal(await tab(page, 'beta panel').count(), 0);
      await page.goto(workspaceUrl(page) + boardPath('beta'));
      await expect(notice(page)).toBeVisible();
      assert.deepEqual(await logged(page, 'beta.board'), []);
    },
    { enabled: ['alpha'] }
  );

  await check('turning a plugin off ends its page and tabs', async page => {
    await startFromSidebar(page);
    await open(page, 'beta', 'beta.board');
    await panel(page, 'beta.board').waitFor();
    await page.getByTestId('settings-modal-trigger').click();
    const settings = page.getByRole('dialog');
    await settings.getByTestId('plugin-settings').click();
    await settings.getByTitle('Disable Beta').click();
    await page.waitForFunction(() =>
      window.viewLog.includes('beta.board:dispose')
    );
    await page.keyboard.press('Escape');
    await expect(notice(page)).toBeVisible();
    assert.equal(await panel(page, 'beta.board').count(), 0);
    await page.goBack();
    await openNote(page);
    await expect(tab(page, 'alpha panel')).toBeVisible();
    assert.equal(await tab(page, 'beta panel').count(), 0);
  });

  await check('menus for one note and for several', async page => {
    await openNote(page);
    const docId = new URL(page.url()).pathname.split('/').pop();
    await entry(page, 'alpha.header').click();
    await expect.poll(() => menuCalls(page)).toHaveLength(1);
    await page.getByTestId('header-dropDownButton').first().click();
    await expect(entry(page, 'beta.write')).toBeVisible();
    await entry(page, 'alpha.write').click();
    await expect.poll(() => menuCalls(page)).toHaveLength(2);
    const workspace = new URL(page.url()).pathname.split('/')[2];
    assert.deepEqual(await menuCalls(page), [
      ['alpha.header', { menu: 'doc.header', workspace, docIds: [docId] }],
      ['alpha.write', { menu: 'doc.menu', workspace, docIds: [docId] }],
    ]);
    await page.evaluate(() =>
      window.viewContexts.alpha.commands.presentMenu(
        'alpha.one',
        ({ docIds }) => `One of ${docIds.length}`
      )
    );
    await newNote(page);
    await page.getByTestId('all-pages').click();
    const rows = page.getByTestId('doc-list-item');
    await expect.poll(() => rows.count()).toBeGreaterThan(1);
    await rows.first().hover();
    await rows.first().getByTestId('doc-list-operation-button').click();
    await expect(entry(page, 'alpha.one')).toHaveText('One of 1');
    await expect(entry(page, 'alpha.many')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu')).toHaveCount(0);

    // The list sorts itself anew while the notes are saved.
    const ids = await rows.evaluateAll(all => all.map(el => el.dataset.docId));
    const row = id => page.locator(`[data-doc-id="${id}"]`).first();
    const position = { x: 200, y: 10 };
    await row(ids[0]).click({ modifiers: ['Shift'], position });
    await row(ids[1]).click({ position });
    await expect(entry(page, 'alpha.many')).toBeVisible();
    // It takes one note at a time.
    assert.equal(await entry(page, 'alpha.one').count(), 0);
    // The bar with this button is no dialog that a view has to wait for.
    await openByCommand(page, 'alpha.board');
    await entry(page, 'alpha.many').click();
    await expect.poll(() => menuCalls(page)).toHaveLength(3);
    assert.equal(await menuResult(page), 'opened');
    await expect(panel(page, 'alpha.board')).toBeVisible();
    const [, target] = (await menuCalls(page))[2];
    assert.equal(target.menu, 'docs.context');
    assert.equal(new Set(target.docIds).size, 2);
    await expect(entry(page, 'alpha.many')).toHaveCount(0);
  });

  await check(
    'exports of plugins appear beside those of AFFiNE',
    async page => {
      await openNote(page);
      await page.getByTestId('header-dropDownButton').first().click();
      await page.getByRole('menuitem', { name: 'Export' }).hover();
      await entry(page, 'alpha.export').click();
      await expect
        .poll(async () => (await menuCalls(page))[0]?.[1].menu)
        .toBe('app.export');
    }
  );

  // Publish a note as the server would, from the bytes of a real one.
  const published = {};
  await check('a note with a plugin block can be published', async page => {
    await startFromSidebar(page);
    // The plugin block of the other note opens this one.
    const secondId = new URL(page.url()).pathname.split('/').pop();
    await addText(page, 'Second note');
    await newNote(page);
    // The plugin hears of the new note a moment later.
    await page.waitForFunction(id => {
      const { current } = window.viewContexts.alpha.workspaces;
      return current?.activeDocId && current.activeDocId !== id;
    }, secondId);
    const made = await page.evaluate(async secondId => {
      const ctx = window.viewContexts.alpha;
      const workspace = ctx.workspaces.current;
      const doc = await ctx.docs.get(workspace, workspace.activeDocId);
      doc.transact(() =>
        doc.insertCustomBlock({
          flavour: 'org.example.alpha:card',
          text: 'Card fallback',
          props: { title: 'Published' },
        })
      );
      const { doc: root, docs } = window.currentWorkspace.docCollection;
      const bytes = doc => [...window.Y.encodeStateAsUpdate(doc)];
      return {
        workspaceId: workspace.id,
        docId: doc.id,
        root: bytes(root),
        note: bytes(docs.get(doc.id).spaceDoc),
        secondId,
        second: bytes(docs.get(secondId).spaceDoc),
      };
    }, secondId);
    await expect(page.locator('[data-card]')).toContainText('"shared":false');
    Object.assign(published, made);
  });
  const reader = signedIn => ({
    account: signedIn ? 'reader' : 'local',
    start: () =>
      `${origin}/workspace/${published.workspaceId}/${published.docId}`,
    answer: (url, request) => {
      const { pathname } = url;
      const id = 'reader';
      const base = `/api/workspaces/${published.workspaceId}/public-docs/`;
      const bytes = {
        [base + published.docId]: published.note,
        [base + published.secondId]: published.second,
        [`${base}${published.docId}/root-doc`]: published.root,
        [`${base}${published.secondId}/root-doc`]: published.root,
      }[pathname];
      if (bytes) {
        return {
          contentType: 'application/octet-stream',
          headers: { 'publish-mode': 'page' },
          body: Buffer.from(bytes),
        };
      }
      if (!signedIn) {
        return;
      }
      if (pathname === '/api/auth/session') {
        return { json: { user: { id } } };
      }
      if (pathname === '/api/auth/methods') {
        return { json: {} };
      }
      if (pathname === '/graphql') {
        const { operationName } = request.postDataJSON();
        const data = {
          getCurrentUser: {
            currentUser: {
              id,
              name: 'Reader',
              email: 'reader@example.test',
              emailVerified: true,
              avatarUrl: null,
              hasPassword: true,
              features: [],
            },
          },
          getWorkspaces: { workspaces: [] },
          serverConfig: {
            serverConfig: {
              version: '99.0.0',
              baseUrl: origin,
              name: 'Example',
              features: [],
              type: 'Affine',
              initialized: true,
              calendarProviders: [],
              credentialsRequirement: {
                password: { minLength: 8, maxLength: 32 },
              },
            },
          },
        }[operationName];
        return data && { json: { data } };
      }
    },
  });
  for (const signedIn of [false, true]) {
    const who = signedIn ? 'a signed-in' : 'an anonymous';
    await check(
      `${who} reader sees the plugin block of a published note`,
      async page => {
        const card = page.locator('[data-card]');
        await expect(card).toHaveText(
          JSON.stringify({
            title: 'Published',
            shared: true,
            read: true,
            write: 'read_only',
          })
        );
        assert.equal(await open(page, 'alpha', 'alpha.board'), 'unavailable');
        // A public snapshot can have the same ID as a member workspace.
        const access = await page.evaluate(async () => {
          const { storage, tasks } = window.viewContexts.alpha;
          async function result(read) {
            try {
              await read();
              return 'allowed';
            } catch (error) {
              return error.code;
            }
          }
          return {
            files: await result(() => storage.blobs.get('example')),
            collections: await result(() => storage.local.collections()),
            workspace: await result(() => storage.workspace.entries()),
            user: await result(() => storage.user.entries()),
            lock: await result(() => tasks.exclusive('example', () => {})),
          };
        });
        assert.deepEqual(access, {
          files: 'permission_denied',
          collections: 'permission_denied',
          workspace: 'permission_denied',
          user: 'unavailable',
          lock: 'permission_denied',
        });
        const signIn = page.getByRole('button', { name: /Login or Sign Up/ });
        await expect(signIn).toHaveCount(signedIn ? 0 : 1);
        assert.equal(await entry(page, 'alpha.header').count(), 0);
        assert.equal(await tab(page, 'alpha panel').count(), 0);

        // Plugin code can lead to another published note, as links do.
        const go = (docId, blockId) =>
          page.evaluate(
            ([docId, blockId]) => {
              const { docs, workspaces } = window.viewContexts.alpha;
              docs.open(workspaces.current, docId, blockId);
            },
            [docId, blockId]
          );
        const at = id => page.waitForURL(url => url.pathname.endsWith(id));
        const second = page.locator('affine-paragraph', {
          hasText: 'Second note',
        });
        const first = page.url();
        await go(published.docId);
        await go(published.secondId);
        await at(published.secondId);
        await expect(second).toBeVisible();
        await expect(card).toHaveCount(0);
        const blockId = await second.getAttribute('data-block-id');
        await page.goBack();
        await expect(card).toContainText('"read":true');
        assert.equal(page.url(), first);
        await go(published.secondId, blockId);
        await at(published.secondId);
        assert.equal(new URL(page.url()).searchParams.get('blockIds'), blockId);
        await expect(second).toBeVisible();
      },
      reader(signedIn)
    );
    await check(
      `${who} reader without the plugin sees its text`,
      async page => {
        await expect(page.getByText('Card fallback')).toBeVisible();
        assert.equal(await page.locator('[data-card]').count(), 0);
      },
      { ...reader(signedIn), enabled: [] }
    );
  }
} else {
  const launcher = page =>
    page.getByRole('button', { name: 'Plugins', exact: true });
  const sheet = page => page.locator('dialog.affine-ext-sheet');
  const goHome = async page => {
    const more = page.getByTestId('detail-page-header-more-button');
    const settings = page.getByTestId('settings-button');
    await more.or(settings).filter({ visible: true }).first().waitFor();
    if (await more.isVisible()) {
      await page.getByTestId('page-header-back').tap();
    }
    await settings.waitFor();
  };

  await check(
    'Z01 mobile sheet retains touch focus after a contributor unloads',
    async page => {
      await goHome(page);
      await launcher(page).tap();
      await sidebarOwners(page);
    },
    { toolbars: true }
  );

  await check('Z06 mobile nested note link and Back', async (page, context) => {
    await goHome(page);
    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    await launcher(page).tap();
    await panel(page, 'alpha.panel').waitFor();
    await sheet(page).getByRole('button', { name: 'Close' }).tap();
    await nestedView(page, context);
  });

  await check('a page opens from Home, and Back returns there', async page => {
    await goHome(page);
    await launcher(page).tap();
    // Nothing about a note without one.
    assert.equal(await sheet(page).getByText('alpha chat').count(), 0);
    assert.equal(await panel(page, 'alpha.panel').count(), 0);
    await sheet(page).getByRole('button', { name: 'alpha board' }).tap();
    const board = panel(page, 'alpha.board');
    await expect(board).toBeVisible();
    await expect(sheet(page)).not.toBeVisible();
    await expect(launcher(page)).not.toBeVisible();
    await board.getByText('alpha.board last').tap();
    await page.reload();
    await expect(board).toBeVisible();
    await page.getByTestId('page-header-back').tap();
    await expect(page.getByTestId('settings-button')).toBeVisible();
    await launcher(page).tap();
    await sheet(page).getByRole('button', { name: 'beta board' }).tap();
    await expect(panel(page, 'beta.board')).toBeVisible();
    await page.goBack();
    await expect(page.getByTestId('settings-button')).toBeVisible();
    assert.equal(await panel(page, 'beta.board').count(), 0);
  });

  await check('a link in a note opens its page', async (page, context) => {
    await goHome(page);
    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    await (await addViewLink(page, 'two')).tap();
    await panel(page, 'alpha.board').waitFor();
    assert.deepEqual((await shown(page, 'alpha.board')).params, {
      word: 'two',
    });
    assert.equal(context.pages().length, 1);
    await page.goBack();
    await openNote(page);
  });

  await check('views open in front of what covers the page', async page => {
    await goHome(page);
    const board = panel(page, 'alpha.board');
    const last = board.getByText('alpha.board last');
    const chat = panel(page, 'alpha.chat');
    await launcher(page).tap();
    await sheet(page).getByRole('button', { name: 'alpha board' }).tap();
    await last.tap();
    await page.goBack();
    await page.getByTestId('settings-button').tap();
    const settings = page.getByRole('dialog').filter({ hasText: 'Alpha' });
    await settings.locator('[data-plugin="org.example.alpha"]').waitFor();
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(settings).toHaveCount(0);
    await last.tap();
    await page.goBack();

    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    // The Plugins sheet makes way for a page, and shows a sidebar view itself.
    await launcher(page).tap();
    assert.equal(await open(page, 'alpha', 'alpha.chat'), 'opened');
    await chat.getByText('alpha.chat last').tap();
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(sheet(page)).not.toBeVisible();
    await last.tap();
    await page.goBack();
    await openNote(page);

    await page.evaluate(() => {
      window.ownPanel = window.viewContexts.alpha.ui.openPanel('Mine', () => ({
        dispose() {},
      }));
    });
    for (const id of ['alpha.board', 'alpha.chat']) {
      assert.equal(await open(page, 'alpha', id), 'unavailable');
    }
    await page.evaluate(() => window.ownPanel.close());
    assert.equal(await open(page, 'alpha', 'alpha.chat'), 'opened');
    await expect(chat).toBeVisible();
  });

  await check('a page of a missing plugin says so', async page => {
    // Going home starts a profile worker. Leaving immediately can cancel
    // WebKit's download and surface an unrelated load error in the old page.
    await goHome(page);
    if (engine === webkit && !loadedProfile.has(page)) {
      await page.waitForEvent('requestfinished', isProfile);
    }
    await page.goto(workspaceUrl(page) + '/plugin/org.example.none/none.board');
    await expect(notice(page)).toContainText('org.example.none');
    await notice(page).getByRole('button').tap();
    await expect(page.getByRole('dialog').first()).toContainText('Alpha');
  });

  await check('a sidebar view lives in the sheet of every note', async page => {
    await goHome(page);
    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    await launcher(page).tap();
    await panel(page, 'alpha.panel').waitFor();
    await sheet(page).getByRole('button', { name: 'alpha chat' }).tap();
    const chat = panel(page, 'alpha.chat');
    await chat.locator('input').fill('draft');
    const first = (await shown(page, 'alpha.chat')).docId;
    await sheet(page).getByRole('button', { name: 'Close' }).tap();
    await page.getByTestId('page-header-back').tap();
    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    await launcher(page).tap();
    await sheet(page).getByRole('button', { name: 'alpha chat' }).tap();
    await expect(chat.locator('input')).toHaveValue('draft');
    await expect
      .poll(async () => (await shown(page, 'alpha.chat')).docId)
      .not.toBe(first);
    const events = await logged(page, 'alpha.chat');
    assert.equal(events.filter(event => event === 'mount').length, 1);
    // Back leaves the view, then the sheet.
    await sheet(page).getByRole('button', { name: 'Back' }).tap();
    await expect(chat).not.toBeVisible();
    await expect(sheet(page)).toBeVisible();
  });

  await check('the menu of a note has the commands of plugins', async page => {
    await goHome(page);
    await page.getByRole('tab', { name: 'New Page' }).tap();
    await openNote(page);
    await page.getByTestId('detail-page-header-more-button').tap();
    for (const id of ['header', 'write', 'export', 'all']) {
      await expect(entry(page, `alpha.${id}`)).toHaveCount(1);
      await expect(entry(page, `alpha.${id}`)).toBeVisible();
    }
    // The menu closes after its command has run.
    await openByCommand(page, 'alpha.board');
    await entry(page, 'alpha.write').tap();
    await expect
      .poll(async () => (await menuCalls(page))[0]?.[1].docIds.length)
      .toBe(1);
    assert.equal(await menuResult(page), 'opened');
    await panel(page, 'alpha.board').getByText('alpha.board last').tap();
    await page.goBack();
    await openNote(page);

    // A question to the user stays in front.
    await page.getByTestId('detail-page-header-more-button').tap();
    await page.getByRole('button', { name: 'Move to trash' }).tap();
    const cancel = page.getByTestId('confirm-modal-cancel');
    await expect(cancel).toBeVisible();
    for (const id of ['alpha.board', 'alpha.chat']) {
      assert.equal(await open(page, 'alpha', id), 'unavailable');
    }
    await cancel.tap();
    await expect(cancel).toHaveCount(0);
    assert.equal(await open(page, 'alpha', 'alpha.board'), 'opened');
    await expect(panel(page, 'alpha.board')).toBeVisible();
  });
}

await browser.close();
console.log(failures.length ? `${failures.length} failed` : 'All passed');
process.exitCode = failures.length ? 1 : 0;
