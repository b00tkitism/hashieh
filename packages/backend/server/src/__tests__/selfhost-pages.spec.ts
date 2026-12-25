import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import test from 'ava';
import express from 'express';
import request from 'supertest';

import { DocRendererController } from '../core/doc-renderer/controller';
import { StaticFilesResolver } from '../core/selfhost/static';
import { DeploymentType, Namespace } from '../env';

const chrome =
  'AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36';
const safari = 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0';
const agents = {
  mobile: {
    'Android phone': `Mozilla/5.0 (Linux; Android 14; Pixel 7) ${chrome.replace('Safari', 'Mobile Safari')}`,
    iPhone: `Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) ${safari} Mobile/15E148 Safari/604.1`,
  },
  web: {
    computer: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${chrome}`,
    // A phone sends these for "Desktop site" in the menu of its browser.
    'Android phone that asks for the desktop site': `Mozilla/5.0 (X11; Linux x86_64) ${chrome}`,
    'iPhone or iPad that asks for the desktop site': `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${safari} Safari/605.1.15`,
    // AFFiNE gives tablets the desktop page.
    'Android tablet': `Mozilla/5.0 (Linux; Android 14; SM-X710) ${chrome}`,
    iPad: `Mozilla/5.0 (iPad; CPU OS 12_2 like Mac OS X) ${safari} Mobile/15E148 Safari/604.1`,
    'link preview':
      'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
    'something without a name': '',
  },
};

const root = mkdtempSync(join(tmpdir(), 'affine-selfhost-'));
const { projectRoot, NAMESPACE, DEPLOYMENT_TYPE } = env;
const app = express();

test.before(() => {
  for (const [folder, page] of [
    ['static', 'web'],
    ['static/mobile', 'mobile'],
    ['static/admin', 'admin'],
  ]) {
    const files = {
      'selfhost.html': `${page} page`,
      'assets-manifest.json': JSON.stringify({
        js: [`${page}.js`],
        css: [],
        inlineScript: `watch('${page}')`,
      }),
      [`js/${page}.0a1b2c3d.js`]: page,
      [`js/${page}-0.27.5.worker.js`]: page,
      '0a1b2c3d4e5f6071.wasm': page,
    };
    for (const [file, content] of Object.entries(files)) {
      const path = join(root, folder, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  }
  Object.assign(env, {
    projectRoot: root,
    NAMESPACE: Namespace.Production,
    DEPLOYMENT_TYPE: DeploymentType.Selfhosted,
  });
  const config = { server: { path: '' } } as any;
  const renderer = new DocRendererController(
    {} as any,
    {} as any,
    config,
    {} as any
  );
  app.get('/workspace/*path', (req, res, next) => {
    renderer.render(req, res).catch(next);
  });
  new StaticFilesResolver(
    config,
    { httpAdapter: { getInstance: () => app } } as any,
    { use: (_req: unknown, _res: unknown, next: () => void) => next() } as any
  ).onModuleInit();
});

test.after.always(() => {
  Object.assign(env, { projectRoot, NAMESPACE, DEPLOYMENT_TYPE });
  rmSync(root, { recursive: true, force: true });
});

for (const [page, devices] of Object.entries(agents)) {
  for (const [device, agent] of Object.entries(devices)) {
    test(`the ${page} page is for: ${device}`, async t => {
      const get = (path: string) =>
        request(app).get(path).set('User-Agent', agent).expect(200);
      for (const path of ['/', '/sign-in', '/invite/one']) {
        t.is((await get(path)).text, `${page} page`, path);
      }
      const { text } = await get('/workspace/one/home');
      t.true(text.includes(`<script src="/${page}.js"`));
      // It has to be there when that file is lost.
      const [watching] = text.split(`<script src=`);
      t.true(watching.includes(`<script>watch('${page}')</script>`));
      // Without it the page lies under the clock of an installed iPhone app.
      t.is(text.includes('viewport-fit=cover'), page === 'mobile');
    });
  }
}

test('a phone gets the desktop page when its owner has chosen that', async t => {
  const get = (path: string, cookie: string) =>
    request(app)
      .get(path)
      .set('User-Agent', agents.mobile.iPhone)
      .set('Cookie', cookie)
      .expect(200);
  for (const path of ['/', '/workspace/one/home']) {
    const phone = await get(path, 'other=1');
    t.regex(phone.text, /mobile page|mobile\.js/);
    t.falsy(phone.headers['set-cookie']);

    const desktop = await get(path, 'other=1; affine_desktop_page=1');
    t.regex(desktop.text, /web page|web\.js/);
    // Without this, an iPhone forgets the choice after a week.
    t.regex(
      desktop.headers['set-cookie'][0],
      /^affine_desktop_page=1; Max-Age=31536000; Path=\/;.* SameSite=Lax$/
    );
    // Browsers and proxies may not mix the two pages up.
    for (const { headers } of [phone, desktop]) {
      t.regex(headers.vary, /Cookie, User-Agent/);
    }
  }
});

test('browsers keep the files that have a hash in their name, and ask for all others', async t => {
  const get = async (path: string, status = 200) =>
    (await request(app).get(path).expect(status)).headers['cache-control'];
  const kept = 'public, max-age=31536000, immutable';
  for (const page of ['web', 'mobile']) {
    t.is(await get(`/js/${page}.0a1b2c3d.js`), kept);
    t.regex(await get(`/js/${page}-0.27.5.worker.js`), /max-age=0/);
  }
  t.is(await get('/admin/js/admin.0a1b2c3d.js'), kept);
  t.is(await get('/0a1b2c3d4e5f6071.wasm'), kept);
  for (const path of ['/', '/workspace/one/home', '/assets-manifest.json']) {
    t.notRegex((await get(path)) ?? '', /max-age=[1-9]/, path);
  }
  // A page stands in for a file of another version that is gone.
  t.notRegex((await get('/js/web.ffffffff.js')) ?? '', /max-age=[1-9]/);
});
