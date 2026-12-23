import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openWorkspace } from './documents-fixture.mjs';

const wait = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function until(done) {
  const end = Date.now() + 10_000;
  while (!done()) {
    assert(Date.now() < end, 'Timed out');
    await wait(5);
  }
}

async function mount(t, markdown, options) {
  const opened = await openWorkspace(t);
  const el = document.createElement('div');
  const view = opened.ctx.ui.renderMarkdown(el, markdown, options);
  // Before that, it shows the text as it is.
  await until(
    () =>
      !el.querySelector('.ext-markdown')?.textContent.includes('READY') ||
      el.querySelector('hr')
  );
  return { ...opened, el, view, root: el.querySelector('.ext-markdown') };
}
const ready = '\n\n---\n';

test('Markdown becomes elements', async t => {
  const { root } = await mount(
    t,
    `# Title READY

Some **bold**, *italic* and \`code\` with [a link](https://example.test/).

- one
  - below
- two

3. three

- [x] done

| a | b |
| - | - |
| 1 | 2 |

> quoted

\`\`\`js
const a = '<b>';
\`\`\`
${ready}`
  );
  assert.equal(root.querySelector('h1').textContent, 'Title READY');
  assert.equal(root.querySelector('strong').textContent, 'bold');
  assert.equal(root.querySelector('em').textContent, 'italic');
  assert.equal(root.querySelector('p code').textContent, 'code');
  assert.equal(root.querySelector('a').href, 'https://example.test/');
  assert.equal(root.querySelector('ul li ul li').textContent, 'below');
  assert.equal(root.querySelector('ol').getAttribute('start'), '3');
  assert(root.querySelector('input[type=checkbox][checked][disabled]'));
  assert.equal(root.querySelectorAll('td').length, 2);
  assert.equal(root.querySelectorAll('th').length, 2);
  assert.equal(root.querySelector('blockquote').textContent, 'quoted');
  assert.equal(root.querySelector('pre code').textContent, "const a = '<b>';");
  assert.equal(root.querySelector('p').dir, 'auto');
});

test('nothing in the text runs or loads', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Loaded a file'));
  const { root } = await mount(
    t,
    `READY <script>alert(1)</script><img src=x onerror=alert(1)>

<iframe src="https://example.test/"></iframe>

<div onclick="alert(1)">text</div>

[one](javascript:alert(1)) [two](data:text/html,<script>alert(1)</script>)
[three](JaVaScRiPt:alert(1)) <a href="javascript:alert(1)">four</a>

![picture](https://example.test/track.png)
${ready}`
  );
  assert.equal(root.querySelector('script,iframe,img,style,object'), null);
  for (const element of root.querySelectorAll('*')) {
    for (const { name, value } of element.attributes) {
      assert(!name.startsWith('on'), name);
      assert(!/^(?:javascript|data):/i.test(value), value);
    }
  }
  const picture = [...root.querySelectorAll('a')].at(-1);
  assert.equal(picture.textContent, 'picture');
  assert.equal(picture.href, 'https://example.test/track.png');
});

test('links to notes open them, and a plugin can take over', async t => {
  const links = [];
  const { ctx, ws, host } = await openWorkspace(t);
  const doc = await ctx.docs.create(ws, { title: 'Target' });
  const id = doc.id ?? doc;
  const url = ctx.docs.link(ws, { doc: id, block: 'line' });
  const opened = [];
  host.binding.openDoc = (...args) => opened.push(args);
  const show = async options => {
    const el = document.createElement('div');
    ctx.ui.renderMarkdown(
      el,
      `[x](${url}) [y](https://example.test/)`,
      options
    );
    await until(() => el.querySelectorAll('a').length === 2);
    return el.querySelectorAll('a');
  };
  const [note] = await show();
  assert.equal(note.getAttribute('role'), 'link');
  assert.equal(note.tabIndex, 0);
  assert.equal(note.textContent, 'x');
  note.click();
  assert.deepEqual(opened, [[id, { blockId: 'line' }]]);
  const anchors = await show({ onLink: link => links.push(link) });
  anchors.forEach(link => link.click());
  assert.deepEqual(links, [
    { doc: id, block: 'line' },
    { url: 'https://example.test/' },
  ]);
  assert.equal(opened.length, 1);
});

test('a growing text keeps what is there, and leaves nothing', async t => {
  const { view, root, el, ctx } = await mount(t, `READY first${ready}`);
  const before = ctx.diagnostics.snapshot().resources.markdown;
  assert.equal(before, 1);
  const [first] = root.children;
  let text = `READY first${ready}`;
  for (let index = 0; index < 1000; index++) {
    text += `word${index} `;
    view.update(text);
    if (index % 100 === 0) {
      await wait(20);
    }
  }
  await until(() => root.textContent.includes('word999'));
  assert.equal(root.children[0], first);
  assert.equal(root.children.length, 3);
  view.update('short');
  await until(() => root.textContent === 'short');
  assert.equal(root.children.length, 1);
  assert.throws(() => view.update(5), { code: 'invalid' });
  view.update('late');
  view.dispose();
  assert.equal(el.childNodes.length, 0);
  await wait(50);
  assert.equal(el.childNodes.length, 0);
  assert.equal(ctx.diagnostics.snapshot().resources.markdown, undefined);
  assert.throws(() => view.update('again'), { code: 'closed' });
});
