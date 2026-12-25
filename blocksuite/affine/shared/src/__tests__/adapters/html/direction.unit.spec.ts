import type { Root } from 'hast';
import rehypeParse from 'rehype-parse';
import rehypeStringify from 'rehype-stringify';
import { unified } from 'unified';
import { describe, expect, test } from 'vitest';

import { addTextDirection } from '../../../adapters/html/direction';

const mark = (html: string) => {
  const ast = unified()
    .use(rehypeParse, { fragment: true })
    .parse(html) as Root;
  addTextDirection(ast);
  return unified().use(rehypeStringify).stringify(ast);
};

describe('the direction of text in exported HTML', () => {
  test('English text stays as it is', () => {
    const html =
      '<h1>Title</h1><p>Hello سلام</p><ul><li>One<ul><li>Two</li></ul></li></ul><p>12</p>';
    expect(mark(html)).toBe(html);
  });

  test('Persian text, and English text within', () => {
    expect(mark('<p>سلام Hello</p>')).toBe('<p dir="rtl">سلام Hello</p>');
    expect(mark('<ul><li>یک<ul><li>Two</li></ul></li></ul>')).toBe(
      '<ul dir="rtl"><li>یک<ul dir="ltr"><li>Two</li></ul></li></ul>'
    );
  });

  test('code runs from left to right', () => {
    expect(mark('<pre><code>// سلام</code></pre>')).toBe(
      '<pre><code>// سلام</code></pre>'
    );
    expect(mark('<li>یک<pre><code>// سلام</code></pre></li>')).toBe(
      '<li dir="rtl">یک<pre dir="ltr"><code>// سلام</code></pre></li>'
    );
  });

  test('blocks below a Persian one are indented at the right', () => {
    const children = (style: string, text: string, dir = '') =>
      `<div class="affine-block-children-container" style="${style}: 26px;"${dir}><p>${text}</p></div>`;
    expect(mark(children('padding-left', 'سلام'))).toBe(
      children('padding-right', 'سلام', ' dir="rtl"')
    );
    expect(mark(children('padding-left', 'Hello'))).toBe(
      children('padding-left', 'Hello')
    );
  });
});
