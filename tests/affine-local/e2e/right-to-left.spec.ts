import { test } from '@affine-test/kit/playwright';
import { selectAllByKeyboard } from '@affine-test/kit/utils/keyboard';
import { openHomePage } from '@affine-test/kit/utils/load-page';
import {
  clickNewPageButton,
  getBlockSuiteEditorTitle,
  waitForEditorLoad,
} from '@affine-test/kit/utils/page-logic';
import type { EditorHost } from '@blocksuite/affine/std';
import type { Page } from '@playwright/test';
import { expect } from '@playwright/test';

type Block = [
  flavour: string,
  props: Record<string, unknown> & { text?: string },
  children?: Block[],
];

const text = (value: string, props = {}): Block => [
  'paragraph',
  { type: 'text', text: value, ...props },
];
const item = (value: string, children?: Block[], props = {}): Block => [
  'list',
  { type: 'bulleted', text: value, ...props },
  children,
];

/** Fills the note of the page as an old note is, so without the editor. */
async function fill(page: Page, blocks: Block[]) {
  await page.evaluate((blocks: any) => {
    const store: any = document.querySelector<EditorHost>(
      '.affine-page-viewport editor-host'
    )!.store;
    const note = store.getModelsByFlavour('affine:note')[0];
    const Text = store.root.props.title.constructor;
    note.children.forEach((child: any) => store.deleteBlock(child));
    const add = (blocks: any[], parent: string) =>
      blocks.forEach(([flavour, { text, ...props }, children]) => {
        const id = store.addBlock(
          `affine:${flavour}`,
          text === undefined ? props : { ...props, text: new Text(text) },
          parent
        );
        if (children) add(children, id);
      });
    add(blocks, note.id);
    store.resetHistory();
  }, blocks as any);
}

const read = (page: Page) =>
  page.evaluate(() => {
    const { store } = document.querySelector<EditorHost>(
      '.affine-page-viewport editor-host'
    )!;
    const lines = (model: any): any[] =>
      model.children.flatMap((child: any) => [
        [child.flavour.slice(7), child.props.type, `${child.props.text}`],
        ...(child.children.length ? [lines(child)] : []),
      ]);
    return lines(store.getModelsByFlavour('affine:note')[0]);
  });

/** Where the text is, and the free room at both sides of it in its line. */
const place = (page: Page, value: string) =>
  page.evaluate(value => {
    const walker = document.createTreeWalker(
      document.querySelector('.affine-page-viewport')!,
      NodeFilter.SHOW_TEXT
    );
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const start = node.textContent!.indexOf(value);
      if (start < 0 || !node.parentElement?.closest('v-text')) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + value.length);
      const { x, y, width, height, right } = range.getBoundingClientRect();
      const line = node.parentElement
        .closest('.affine-page-viewport')!
        .querySelector('affine-note')!
        .getBoundingClientRect();
      return {
        x,
        y,
        width,
        height,
        left: x - line.x,
        right: line.right - right,
      };
    }
    throw new Error(`"${value}" is not on the page`);
  }, value);

const caret = (page: Page) =>
  page.evaluate(() => {
    const { focusNode, focusOffset } = getSelection()!;
    const range = document.createRange();
    range.setStart(focusNode!, focusOffset);
    let rect = range.getBoundingClientRect();
    if (!rect.height) rect = focusNode!.parentElement!.getBoundingClientRect();
    return rect.x;
  });

async function press(page: Page, ...keys: string[]) {
  for (const key of keys) {
    await page.keyboard.press(key);
    await page.waitForTimeout(60);
  }
}

/** Puts the caret behind the text. */
async function goTo(page: Page, value: string) {
  const { x, y, width, height } = await place(page, value);
  await page.mouse.click(x + width / 2, y + height / 2);
  await press(page, 'End');
}

test.beforeEach(async ({ page }) => {
  await openHomePage(page);
  await waitForEditorLoad(page);
  await clickNewPageButton(page);
});

test('each block runs the way of its first letter', async ({ page }) => {
  const blocks = [
    text('سلام Hello (یک)!'),
    text('Hello سلام!'),
    text('עברית'),
    text('عنوان', { type: 'h1' }),
    text('نقل', { type: 'quote' }),
    item('مورد', [item('تو در تو', [item('سوم')])]),
    item('Item', [item('Nested')]),
    item('شماره', undefined, { type: 'numbered', order: 1 }),
    item('کار', undefined, { type: 'todo' }),
  ];
  await fill(page, blocks);
  const [mixed, quote, first, second, third] = [
    await place(page, 'سلام Hello (یک)!'),
    await place(page, 'نقل'),
    await place(page, 'مورد'),
    await place(page, 'تو در تو'),
    await place(page, 'سوم'),
  ];
  const english = await place(page, 'Hello سلام!');
  expect(english.left).toBeLessThan(5);
  for (const value of ['سلام Hello (یک)!', 'עברית', 'عنوان']) {
    const { right } = await place(page, value);
    expect(right, value).toBeLessThan(5);
  }
  // the bar of the quote, the bullet and the indents are at the right
  expect(quote.right).toBeGreaterThan(mixed.right + 10);
  expect(first.right).toBeGreaterThan(mixed.right + 10);
  expect(second.right).toBeGreaterThan(first.right + 10);
  expect(third.right).toBeGreaterThan(second.right + 10);
  const nested = await place(page, 'Nested');
  expect(nested.left).toBeGreaterThan((await place(page, 'Item')).left + 10);
  for (const value of ['شماره', 'کار']) {
    const icon = page
      .locator('affine-list', { hasText: value })
      .locator('.affine-list-block__prefix, .affine-list-block__todo-prefix');
    const box = (await icon.first().boundingBox())!;
    const { x, width } = await place(page, value);
    expect(box.x, value).toBeGreaterThan(x + width - 2);
  }
});

test('an alignment that was chosen stays', async ({ page }) => {
  await fill(page, [
    text('سلام', { textAlign: 'left' }),
    text('Hello', { textAlign: 'right' }),
    text('میان', { textAlign: 'center' }),
  ]);
  expect((await place(page, 'سلام')).left).toBeLessThan(5);
  expect((await place(page, 'Hello')).right).toBeLessThan(5);
  const { left, right } = await place(page, 'میان');
  expect(Math.abs(left - right)).toBeLessThan(5);
});

test('an empty line runs like the line before, so the caret does not jump', async ({
  page,
}) => {
  await fill(page, [text('سلام'), text('Hello')]);
  await goTo(page, 'سلام');
  await press(page, 'Enter');
  const before = await caret(page);
  expect(before).toBeGreaterThan((await place(page, 'سلام')).x);
  await page.keyboard.type('12 ');
  expect((await place(page, '12')).right).toBeLessThan(5);
  await page.keyboard.type('دو');
  expect((await place(page, 'دو')).right).toBeLessThan(40);
  await press(page, 'Enter');
  await page.keyboard.type('English');
  expect((await place(page, 'English')).left).toBeLessThan(5);
  await press(page, 'Enter');
  await page.keyboard.type('34');
  expect((await place(page, '34')).left).toBeLessThan(5);
});

test('keys go the way that they point to', async ({ page }) => {
  await fill(page, [text('سلام دنیا'), text('Hello')]);
  await goTo(page, 'سلام');
  await press(page, 'Home');
  const start = await caret(page);
  await press(page, 'ArrowLeft', 'ArrowLeft');
  expect(await caret(page)).toBeLessThan(start);
  await press(page, 'ArrowRight', 'ArrowRight');
  expect(await caret(page)).toBeCloseTo(start, 0);
  await press(page, 'ArrowLeft', 'Shift+ArrowLeft', 'Shift+ArrowLeft');
  expect(await page.evaluate(() => getSelection()!.toString())).toBe('لا');
  // over the end of the line into the next one
  await press(page, 'End', 'ArrowLeft');
  await page.keyboard.type('X');
  expect((await read(page)).map(line => line[2])).toEqual([
    'سلام دنیا',
    'XHello',
  ]);
});

test('arrows step over a formula in a Persian line', async ({ page }) => {
  await fill(page, [text('یک دو')]);
  await page.evaluate(() => {
    const host = document.querySelector<EditorHost>(
      '.affine-page-viewport editor-host'
    )!;
    const model = host.store.getModelsByFlavour('affine:paragraph')[0];
    model.text!.insert(' ', 2, { latex: 'a^2' } as never);
  });
  await goTo(page, 'یک');
  await press(page, 'Home', 'ArrowLeft', 'ArrowLeft');
  // the first step selects the formula, the next one leaves it
  await press(page, 'ArrowLeft', 'ArrowLeft');
  await page.keyboard.type('X');
  expect((await read(page))[0][2]).toBe('یک X دو');
});

test('lists are written as in English', async ({ page }) => {
  await fill(page, [text('سلام')]);
  await goTo(page, 'سلام');
  await press(page, 'Enter');
  await page.keyboard.type('- ');
  await page.keyboard.type('یک');
  await press(page, 'Enter', 'Tab');
  await page.keyboard.type('می\u200Cخواهم');
  await press(page, 'Enter', 'Shift+Tab');
  await page.keyboard.type('سه چهار');
  await press(page, 'ArrowRight', 'ArrowRight', 'ArrowRight', 'ArrowRight');
  await page.waitForTimeout(600); // so that Undo takes back this alone
  await press(page, 'Enter', 'ControlOrMeta+z');
  expect((await read(page)).at(-1)[2]).toBe('سه چهار');
  await press(page, 'ControlOrMeta+Shift+Z');
  expect(await read(page)).toEqual([
    ['paragraph', 'text', 'سلام'],
    ['list', 'bulleted', 'یک'],
    [['list', 'bulleted', 'می\u200Cخواهم']],
    ['list', 'bulleted', 'سه '],
    ['list', 'bulleted', 'چهار'],
  ]);
  const inner = await place(page, 'می\u200Cخواهم');
  expect(inner.right).toBeGreaterThan((await place(page, 'یک')).right + 10);
});

test('nothing is stored in the note', async ({ page }) => {
  await fill(page, [text('سلام'), item('مورد')]);
  const stored = () =>
    page.evaluate(() => {
      const { store } = document.querySelector<EditorHost>(
        '.affine-page-viewport editor-host'
      )!;
      return store
        .getModelsByFlavour(['affine:paragraph', 'affine:list'])
        .map(({ yBlock }) => [...yBlock.keys()].sort());
    });
  const before = await stored();
  await goTo(page, 'سلام');
  await page.keyboard.type(' دنیا');
  await expect.poll(async () => (await read(page))[0][2]).toBe('سلام دنیا');
  expect((await stored()).flat().join()).not.toMatch(/dir|rtl/i);
  expect((await stored())[1]).toEqual(before[1]);
});

test('code stays from left to right, also in Persian text', async ({
  page,
}) => {
  await fill(page, [
    text('سلام'),
    ['code', { text: '// توضیح', language: 'javascript' }],
  ]);
  const line = page.locator('affine-code v-line').first();
  await expect(line).toHaveCSS('direction', 'ltr');
});

test('table cells', async ({ page }) => {
  await fill(page, [text('سلام')]);
  await page.evaluate(() => {
    const { store } = document.querySelector<EditorHost>(
      '.affine-page-viewport editor-host'
    )!;
    const Text = (store.root as any).props.title.constructor;
    store.addBlock(
      'affine:table',
      {
        rows: { r: { rowId: 'r', order: 'a0' } },
        columns: {
          a: { columnId: 'a', order: 'a0', width: 200 },
          b: { columnId: 'b', order: 'a1', width: 200 },
        },
        cells: {
          'r:a': { text: new Text('یک') },
          'r:b': { text: new Text('Two') },
        },
      } as never,
      store.getModelsByFlavour('affine:note')[0].id
    );
  });
  const room = async (value: string) => {
    const cell = page.locator('affine-table td', { hasText: value });
    const box = (await cell.boundingBox())!;
    const { x, width } = await place(page, value);
    return { left: x - box.x, right: box.x + box.width - x - width };
  };
  await expect.poll(async () => (await room('یک')).right).toBeLessThan(30);
  expect((await room('Two')).left).toBeLessThan(30);
});

test('the slash menu stays in the window', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 800 });
  await fill(page, [text('سلام')]);
  await goTo(page, 'سلام');
  await press(page, 'Enter');
  await page.keyboard.type('/');
  const menu = page.locator('.slash-menu').first();
  await expect(menu).toBeVisible();
  const box = (await menu.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(1100);
});

test('titles in lists', async ({ page }) => {
  await getBlockSuiteEditorTitle(page).click();
  await page.keyboard.type('گزارش (یک)!');
  await expect(getBlockSuiteEditorTitle(page)).toHaveCSS('direction', 'rtl');
  await page.getByTestId('all-pages').click();
  const title = page
    .getByTestId('doc-list-item-title')
    .filter({ hasText: 'گزارش' });
  await expect(title).toHaveCSS('direction', 'rtl');
  // it stays beside its icon
  const start = await title.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect().x - element.getBoundingClientRect().x;
  });
  expect(start).toBeLessThan(2);
});

test('a block is dropped into a Persian list', async ({
  page,
  browserName,
}) => {
  // The mouse of the test drops on the toolbar there, in English lists too.
  test.skip(browserName === 'webkit');
  await fill(page, [item('یک', [item('دو')]), text('سه'), item('چهار')]);
  await goTo(page, 'چهار');
  const from = await place(page, 'چهار');
  await page.mouse.move(from.x, from.y + 5);
  const grabber = page.locator('.affine-drag-handle-grabber').first();
  await expect(grabber).toBeVisible();
  const box = (await grabber.boundingBox())!;
  const to = await place(page, 'دو');
  await page.mouse.move(box.x + 2, box.y + 5);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y - 20, { steps: 5 });
  await page.mouse.move(to.x, to.y + to.height - 2, { steps: 10 });
  await page.waitForTimeout(300);
  await page.mouse.up();
  await expect
    .poll(() => read(page))
    .toEqual([
      ['list', 'bulleted', 'یک'],
      [
        ['list', 'bulleted', 'دو'],
        ['list', 'bulleted', 'چهار'],
      ],
      ['paragraph', 'text', 'سه'],
    ]);
});

test('the first letter of a composition decides', async ({
  page,
  browserName,
}) => {
  test.skip(browserName !== 'chromium');
  await fill(page, [text('Hello')]);
  await goTo(page, 'Hello');
  await press(page, 'Enter');
  const client = await page.context().newCDPSession(page);
  for (const part of ['س', 'سل', 'سلام']) {
    await client.send('Input.imeSetComposition', {
      text: part,
      selectionStart: part.length,
      selectionEnd: part.length,
    });
    expect((await place(page, part)).right).toBeLessThan(5);
  }
  await client.send('Input.insertText', { text: 'سلام' });
  await selectAllByKeyboard(page);
  expect((await read(page))[1][2]).toBe('سلام');
});

test('an indented code block stays LTR and does not flip parent or next empty line', async ({
  page,
}) => {
  await fill(page, [
    text('Hello'),
    [
      'paragraph',
      { type: 'text', text: '123' },
      [['code', { text: '// توضیح', language: 'javascript' }]],
    ],
    text(''),
  ]);
  const codeContainer = page.locator('.affine-code-block-container').first();
  await expect(codeContainer).toHaveAttribute('dir', 'ltr');
  await expect(page.locator('affine-code v-line').first()).toHaveCSS(
    'direction',
    'ltr'
  );
  expect((await place(page, '123')).left).toBeLessThan(5);
  const lastParagraph = page.locator('affine-paragraph').last();
  await expect(lastParagraph.locator('rich-text > span[hidden]')).toHaveCount(
    0
  );
  await expect(
    lastParagraph.locator('.affine-paragraph-block-container')
  ).toHaveCSS('direction', 'ltr');
});

test('typing a letter clears the hidden RLM marker on a following empty line', async ({
  page,
}) => {
  await fill(page, [text('سلام')]);
  await goTo(page, 'سلام');
  await press(page, 'Enter');
  const second = page.locator('affine-paragraph').nth(1);
  await expect(second.locator('rich-text > span[hidden]')).toHaveCount(1);
  await page.keyboard.type('English');
  await expect(second.locator('rich-text > span[hidden]')).toHaveCount(0);
  expect((await place(page, 'English')).left).toBeLessThan(5);
});

test('hovering a depth-3 RTL list item hits that item for the drag handle', async ({
  page,
}) => {
  await fill(page, [item('یک', [item('دو', [item('سوم')])])]);
  await goTo(page, 'سوم');
  const third = await place(page, 'سوم');
  await page.mouse.move(third.x + third.width / 2, third.y + third.height / 2, {
    steps: 3,
  });
  const grabber = page.locator('.affine-drag-handle-grabber').first();
  await expect(grabber).toBeVisible();
  const box = (await grabber.boundingBox())!;
  expect(
    Math.abs(box.y + box.height / 2 - (third.y + third.height / 2))
  ).toBeLessThan(15);
  const ids = await page.evaluate(() => {
    const lists = [
      ...document.querySelectorAll<HTMLElement>('affine-list'),
    ].map(el => ({
      id: el.dataset.blockId,
      right: el.getBoundingClientRect().right,
    }));
    const widget = document.querySelector('affine-drag-handle-widget') as any;
    return { lists, anchor: widget?.anchorBlockId?.value };
  });
  expect(ids.anchor).toBe(ids.lists[2].id);
  // Hovering the parent right gutter at the child row hits the parent.
  const gutterX = (ids.lists[2].right + ids.lists[1].right) / 2;
  await page.mouse.move(gutterX, third.y + third.height / 2, { steps: 3 });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (document.querySelector('affine-drag-handle-widget') as any)
            ?.anchorBlockId?.value
      )
    )
    .toBe(ids.lists[1].id);
});

test('sensitive inputs do not get unicode-bidi: plaintext', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const types = ['text', 'password', 'url', 'email', 'tel', 'number'];
    const host = document.createElement('div');
    document.body.append(host);
    try {
      const entries = types.map(type => {
        const input = document.createElement('input');
        input.type = type;
        host.append(input);
        return [type, getComputedStyle(input).unicodeBidi];
      });
      const textarea = document.createElement('textarea');
      host.append(textarea);
      entries.push(['textarea', getComputedStyle(textarea).unicodeBidi]);
      return Object.fromEntries(entries);
    } finally {
      host.remove();
    }
  });
  expect(result.text).toBe('plaintext');
  expect(result.textarea).toBe('plaintext');
  for (const type of ['password', 'url', 'email', 'tel', 'number']) {
    expect(result[type], type).not.toBe('plaintext');
  }
});
