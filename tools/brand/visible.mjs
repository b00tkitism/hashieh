// Walk through a running server as a person would and look for AFFiNE's name,
// addresses and mails in every visible text, label, link and page title, and
// for requests to AFFiNE's servers.
//
//   node tools/brand/visible.mjs URL FOLDER [EMAIL PASSWORD]
//
// Run it where `playwright` can be imported (after yarn install). Without EMAIL
// the server must be empty: an owner is made, in the setup page. FOLDER gets a
// picture of every place. The exit code is 1 if something is found.
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

const { chromium, devices } = createRequire(`${process.cwd()}/package.json`)(
  'playwright'
);
const [url, folder, givenEmail, givenPassword] = process.argv.slice(2);
if (!folder) throw new Error('usage: visible.mjs URL FOLDER [EMAIL PASSWORD]');
mkdirSync(folder, { recursive: true });
const email = givenEmail ?? 'owner@example.test';
const password = givenPassword ?? 'brand-check-1A!';

const WANTED =
  /affine\.(pro|fail|run|vip)|AFFiNE|affineassets|toeverything|getaffineapp|affine-web-clipper/i;
// The licences page names AFFiNE, and so do the pages about AFFiNE's licences.
const ALLOWED = [
  ['licences', /^/],
  ['workspace:license', /AFFiNE/],
];
// Words that hold the name in lower case but are no text for people.
const INTERNAL = /^(blob:|data:|assets:|affine:|#|\/)|\.affine\b|affine-plugin/;

const browser = await chromium.launch();
const finds = [];
const hosts = new Set();
let places = 0;

const collect = () => {
  const texts = new Set([document.title]);
  const add = value => value?.trim() && texts.add(value.trim());
  const visit = root => {
    for (const node of root.querySelectorAll('*')) {
      if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(node.tagName)) continue;
      for (const child of node.childNodes)
        if (child.nodeType === 3) add(child.data);
      for (const name of [
        'title',
        'aria-label',
        'alt',
        'placeholder',
        'href',
        'data-tooltip',
      ])
        add(node.getAttribute(name));
      if (/^(INPUT|TEXTAREA)$/.test(node.tagName)) add(node.value);
      if (node.shadowRoot) visit(node.shadowRoot);
    }
  };
  visit(document);
  return [...texts];
};

const check = async (page, place) => {
  places++;
  await page
    .waitForFunction(() => document.body.innerText.trim().length > 20)
    .catch(() => {});
  await page.waitForTimeout(700);
  await page.screenshot({
    path: `${folder}/${String(places).padStart(3, '0')}-${place.replace(/[^\w-]+/g, '_')}.png`,
  });
  for (const text of await page.evaluate(collect)) {
    if (!WANTED.test(text) || INTERNAL.test(text)) continue;
    if (
      ALLOWED.some(([where, what]) => place.endsWith(where) && what.test(text))
    )
      continue;
    finds.push(`${place}: ${text.slice(0, 200)}`);
  }
};

const attempt = async (place, action) => {
  try {
    await action();
  } catch (error) {
    finds.push(
      `${place}: could not be looked at: ${error.message.split('\n')[0]}`
    );
  }
};

const open = async options => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1360, height: 900 },
    ...options.context,
  });
  await context.addInitScript(({ language, theme }) => {
    localStorage.setItem('global-cache:i18n_lng', JSON.stringify(language));
    localStorage.setItem('theme', theme);
  }, options);
  context.on('request', request => {
    const { protocol, host } = new URL(request.url());
    if (/^(https?|wss?):$/.test(protocol) && host !== new URL(url).host)
      hosts.add(host);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('dialog', dialog => dialog.accept());
  return { context, page };
};

const signIn = page =>
  page.evaluate(
    async body => {
      const answer = await fetch('/api/auth/sign-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!answer.ok)
        throw new Error(`sign-in ${answer.status} ${await answer.text()}`);
    },
    { email, password }
  );

const admin = async () => {
  const { context, page } = await open({ language: 'en', theme: 'light' });
  if (!givenEmail) {
    await page.goto(url);
    await page.waitForURL(/admin\/setup/);
    await check(page, 'admin:setup');
    const next = page.getByRole('button', { name: 'Continue' });
    await next.click();
    await page.waitForTimeout(1000);
    await page.fill('#name', 'Owner');
    await page.fill('#email', email);
    await page.locator('input[type=password]').first().fill(password);
    await check(page, 'admin:setup-account');
    await next.click();
    await page.waitForTimeout(2500);
    await check(page, 'admin:setup-end');
    await context.clearCookies();
  }
  await page.goto(`${url}/admin/auth`);
  await check(page, 'admin:sign-in');
  await signIn(page);
  for (const name of [
    'dashboard',
    'accounts',
    'workspaces',
    'settings',
    'about',
  ]) {
    await attempt(`admin:${name}`, async () => {
      await page.goto(`${url}/admin/${name}`);
      await page.waitForTimeout(1500);
      await check(page, `admin:${name}`);
    });
  }
  await attempt('admin:config', async () => {
    await page.goto(`${url}/admin/settings`);
    for (const link of await page
      .locator('a[href^="/admin/settings/"]')
      .evaluateAll(all => all.map(a => a.getAttribute('href')))) {
      await page.goto(url + link);
      await page.waitForTimeout(500);
      await check(page, `admin:${link}`);
    }
  });
  await context.close();
};

const desktop = async (language, theme) => {
  const at = `${language}-${theme}`;
  const { context, page } = await open({ language, theme });
  for (const path of [
    'sign-in',
    '404',
    'expired',
    'invite/none',
    'open-app/url?url=affine://x',
    'magic-link',
    'auth/changePassword',
    'redirect-proxy',
    'template/import',
  ]) {
    await attempt(`${at}:${path}`, async () => {
      await page.goto(`${url}/${path}`);
      await page.waitForTimeout(1500);
      await check(page, `${at}:${path}`);
    });
  }
  await page.goto(url);
  await signIn(page);
  await page.goto(url);
  await page
    .getByTestId('app-sidebar')
    .or(page.getByTestId('sidebar-new-page-button'))
    .first()
    .waitFor();
  await page.waitForTimeout(3000);
  await check(page, `${at}:home`);
  for (const view of [
    'all',
    'journals',
    'chat',
    'tag',
    'collection',
    'trash',
  ]) {
    await attempt(`${at}:${view}`, async () => {
      const root = /\/workspace\/[^/]+/.exec(page.url())?.[0];
      await page.goto(`${url}${root}/${view}`);
      await page.waitForTimeout(2500);
      await check(page, `${at}:${view}`);
    });
  }
  await attempt(`${at}:doc`, async () => {
    await page.getByTestId('sidebar-new-page-button').first().click();
    await page.locator('doc-title .inline-editor').first().click();
    await page.keyboard.type('A note');
    await page.keyboard.press('Enter');
    await page.keyboard.type('/');
    await check(page, `${at}:slash-menu`);
    await page.keyboard.press('Escape');
    await check(page, `${at}:doc`);
    await page
      .getByTestId('cloud-share-menu-button')
      .or(page.getByTestId('local-share-menu-button'))
      .first()
      .click();
    await check(page, `${at}:share`);
    await page.keyboard.press('Escape');
  });
  await attempt(`${at}:commands`, async () => {
    await page.keyboard.press('Control+k');
    await check(page, `${at}:commands`);
    await page.keyboard.press('Escape');
  });
  await attempt(`${at}:help`, async () => {
    await page
      .getByTestId('help-island')
      .first()
      .click({ timeout: 3000 })
      .catch(() => {});
    await check(page, `${at}:help`);
  });
  await attempt(`${at}:import`, async () => {
    await page.getByTestId('slider-bar-import-button').click();
    await check(page, `${at}:import`);
    await page.keyboard.press('Escape');
  });
  await attempt(`${at}:workspaces`, async () => {
    await page.getByTestId('current-workspace-card').first().click();
    await check(page, `${at}:workspaces`);
    await page.keyboard.press('Escape');
  });
  await attempt(`${at}:settings`, async () => {
    await page.getByTestId('settings-modal-trigger').click();
    const side = page.getByTestId('settings-sidebar');
    const items = side.locator('[data-testid]');
    await items.first().waitFor();
    const names = await items.evaluateAll(all =>
      all.map(item => item.dataset.testid)
    );
    for (const name of new Set(names)) {
      if (/avatar|user-info/.test(name)) continue;
      await attempt(`${at}:settings:${name}`, async () => {
        await side.getByTestId(name).first().click();
        await page.waitForTimeout(800);
        await check(
          page,
          `${at}:${/licen/.test(name) ? 'workspace:license' : `settings:${name}`}`
        );
      });
    }
    await side.getByTestId('about-panel-trigger').click();
    await page.getByTestId('open-licenses').click();
    await page.getByText('TOEVERYTHING PTE. LTD.').first().waitFor();
    await check(page, `${at}:licences`);
  });
  await context.close();
};

const phone = async (language, theme) => {
  const at = `phone-${language}-${theme}`;
  const { context, page } = await open({
    language,
    theme,
    context: devices['Pixel 7'],
  });
  // A stable server sends the desktop page to phones too. The page of the mobile
  // app, which the Android app shows, is there under this name.
  await page.goto(url);
  await page.waitForTimeout(3000);
  await check(page, `${at}:desktop-page`);
  await page.route('**/*', async (route, request) =>
    request.resourceType() === 'document'
      ? route.fulfill({
          response: await context.request.get(`${url}/selfhost.html`),
        })
      : route.fallback()
  );
  await page.goto(`${url}/sign-in`);
  await page.waitForTimeout(1500);
  await check(page, `${at}:sign-in`);
  await signIn(page);
  await page.goto(url);
  // The first start writes the sample note and opens it.
  await page.waitForURL(/\/workspace\/[^/]+\/./, { timeout: 60000 });
  await page.goto(`${url}${/\/workspace\/[^/]+/.exec(page.url())[0]}/home`);
  await page.getByTestId('settings-button').waitFor({ timeout: 60000 });
  await check(page, `${at}:home`);
  await attempt(`${at}:workspaces`, async () => {
    await page.getByTestId('workspace-selector-trigger').first().click();
    await check(page, `${at}:workspaces`);
    await page.goto(url);
  });
  await attempt(`${at}:settings`, async () => {
    await page.getByTestId('settings-button').click();
    await page.waitForTimeout(1500);
    await check(page, `${at}:settings`);
    const rows = page.getByTestId('setting-row');
    await rows.last().scrollIntoViewIfNeeded();
    await check(page, `${at}:settings-end`);
    await rows.filter({ hasText: /Legal Info|اطلاعات قانونی/ }).click();
    await check(page, `${at}:licences`);
  });
  await context.close();
};

await attempt('admin', admin);
for (const [walk, ...how] of [
  [desktop, 'en', 'light'],
  [desktop, 'en', 'dark'],
  [desktop, 'fa', 'light'],
  [phone, 'en', 'light'],
  [phone, 'fa', 'dark'],
]) {
  await attempt(how.join('-'), () => walk(...how));
}
await browser.close();

console.log([...new Set(finds)].join('\n'));
const foreign = [...hosts].filter(host => WANTED.test(host));
console.log(`other hosts asked: ${[...hosts].join(', ') || 'none'}`);
console.log(
  `${places} places, ${new Set(finds).size} finds, ${foreign.length} hosts of AFFiNE`
);
process.exit(finds.length || foreign.length ? 1 : 0);
