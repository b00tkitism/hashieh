// The database columns and views of a plugin under the real editor.
//   node test/database-views.mjs [--webkit]
import assert from 'node:assert/strict';

import { check, finish, runTask, settle } from './custom-page.mjs';

/** A note with a database of one text column, which the plugin takes over. */
const open = (page, options = {}) =>
  runTask(
    page,
    async options => {
      window.types = {
        rating: 'ext:org.example.cards:rating',
        gallery: 'ext:org.example.cards:gallery',
      };
      window.registerMore = api => {
        const stars = (el, { value, text, readonly, setValue }) => {
          el.innerHTML = '<span class="stars"></span> <button>+</button>';
          el.querySelector('span').textContent =
            value === null ? `?${text}` : '*'.repeat(value);
          const button = el.querySelector('button');
          button.disabled = readonly;
          button.onclick = event => {
            event.stopPropagation();
            setValue((value ?? 0) + 1);
          };
          return { dispose: () => el.replaceChildren() };
        };
        api.registerDatabaseColumn({
          type: types.rating,
          name: 'Rating',
          defaultValue: 0,
          toText: String,
          fromText: text =>
            /^[0-5]$/.test(text.trim()) ? Number(text) : undefined,
          mountCell: stars,
        });
        api.registerDatabaseView({
          type: types.gallery,
          name: 'Gallery',
          mount(el, props) {
            const show = ({ rows, openRow, transact, readonly }) => {
              window.viewProps = { rows, readonly, transact, openRow };
              el.replaceChildren(
                ...rows.map(({ id, title }) => {
                  const card = document.createElement('button');
                  card.className = 'gallery-card';
                  card.textContent = title;
                  card.onclick = () => openRow(id);
                  return card;
                }),
                field
              );
            };
            const field = document.createElement('input');
            field.className = 'gallery-field';
            show(props);
            return { update: show, dispose: () => el.replaceChildren() };
          },
        });
      };
      await start();
      await openNote({ ...options, fill: () => {} });
      doc.transact(() => {
        window.block = doc.insertBlock(note, {
          flavour: 'affine:database',
          props: {
            title: 'Tasks',
            columns: [{ name: 'Stars', type: types.rating }],
            rows: [
              { title: 'One', Stars: 3 },
              { title: 'Two', Stars: 1 },
            ],
            views: [{ type: 'table' }, { type: types.gallery }],
          },
        });
      });
      window.db = doc.database(block);
      window.stars = db.columns().find(({ name }) => name === 'Stars').id;
      window.values = () => db.rows().map(({ cells }) => cells[stars]);
      store.resetHistory();
    },
    options
  );
const values = page => page.evaluate(() => values());
const stars = page => page.locator('.stars').allTextContents();
const tab = (page, name) =>
  page.locator('data-view-header-views').getByText(name, { exact: true });

await check('a table shows and edits the cells of a plugin', async page => {
  await open(page);
  await page.locator('.stars').first().waitFor();
  assert.deepEqual(await stars(page), ['***', '*']);
  await page.locator('dv-table-view-cell-container button').first().click();
  await settle(page);
  assert.deepEqual(await values(page), [4, 1]);
  assert.deepEqual(await stars(page), ['****', '*']);
  await page.evaluate(() => store.undo());
  await settle(page);
  assert.deepEqual(await values(page), [3, 1]);
  assert.deepEqual(await stars(page), ['***', '*']);

  // Without an editor of its own, any cell can be typed as text.
  await page.locator('.stars').nth(1).click();
  await settle(page);
  if (!(await page.locator('.affine-ext-cell input').count())) {
    await page.locator('.stars').nth(1).click();
  }
  // Someone else has the caret in the other cell.
  await page.evaluate(() => {
    const yCells = store.getBlock(block).model.yBlock.get('prop:cells');
    const [first] = db.rows();
    window.typed = yCells.get(first.id).get(stars).get('value');
  });
  const input = page.locator('.affine-ext-cell input');
  await input.fill('5');
  await input.press('Enter');
  await settle(page);
  assert.deepEqual(await values(page), [3, 5]);
  assert.deepEqual(await stars(page), ['***', '*****']);
  // Only the edited cell was written, so that text is still in the document.
  await page.evaluate(() => {
    typed.delete(0, 1);
    typed.insert(0, '2');
  });
  await settle(page);
  assert.deepEqual(await values(page), [2, 5]);
  assert.deepEqual(await stars(page), ['**', '*****']);
});

await check('a view of a plugin has its tab, tools and rows', async page => {
  await open(page);
  await tab(page, 'Gallery').click();
  const cards = page.locator('.gallery-card');
  await cards.first().waitFor();
  assert.deepEqual(await cards.allTextContents(), ['One', 'Two']);
  assert(await page.locator('data-view-header-tools-filter').count());

  // Typing in the view stays there, and other edits do not disturb it.
  const field = page.locator('.gallery-field');
  await field.click();
  await page.keyboard.type('hello');
  await page.evaluate(() => {
    const [{ id }] = db.rows();
    doc.transact(() => {
      db.setCell(id, 'title', 'Changed');
      db.insertRow({ title: 'Three' });
    });
  });
  await settle(page);
  assert.equal(await field.inputValue(), 'hello');
  assert.deepEqual(await cards.allTextContents(), ['Changed', 'Two', 'Three']);

  const [before, after] = await page.evaluate(async () => {
    const before = values();
    const { rows, transact } = viewProps;
    transact(database => {
      for (const { id } of rows) {
        database.setCell(id, stars, 2);
      }
    });
    const after = values();
    store.undo();
    return [before, after];
  });
  assert.deepEqual(after, [2, 2, 2]);
  assert.deepEqual(await values(page), before);
});

await check('the plugin can stop while its view is open', async page => {
  await open(page);
  await tab(page, 'Gallery').click();
  await page.locator('.gallery-card').first().waitFor();
  const stored = () =>
    page.evaluate(() => {
      const { model } = store.getBlock(block);
      const read = key => JSON.stringify(model.yBlock.get(key));
      return ['prop:columns', 'prop:cells'].map(read);
    });
  const before = await stored();
  await page.evaluate(() => host.disable(host.entries.get(entry.manifest.id)));
  await settle(page);
  assert.equal(await page.locator('.gallery-card, .stars').count(), 0);
  const cells = page.locator('dv-table-view-cell-container');
  await cells.first().waitFor();
  assert.match((await cells.allTextContents()).join('|'), /3.*1/s);
  assert.deepEqual(await stored(), before);
});

await check('a phone shows both', async page => {
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, { scope: 'mobile-page' });
  await page.locator('.stars').first().waitFor();
  assert.deepEqual(await stars(page), ['***', '*']);
  // Tabs that do not fit are in a menu.
  await page.locator('data-view-header-views').getByText('More').click();
  await page.getByText('Gallery', { exact: true }).last().click();
  await page.locator('.gallery-card').first().waitFor();
});

await finish();
