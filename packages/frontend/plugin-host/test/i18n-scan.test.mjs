import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import ts from 'typescript';

const src = new URL('../src/', import.meta.url);
/** Attributes that the user sees or hears. */
const spoken = new Set([
  'aria-label',
  'aria-description',
  'placeholder',
  'title',
  'alt',
  'label',
]);

/** English that a component writes into the page itself. */
function literals(name) {
  const file = ts.createSourceFile(
    name,
    readFileSync(new URL(name, src), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const found = [];
  const report = (node, text) => {
    if (/[A-Za-z]{2}/.test(text)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${name}:${line + 1} ${text.trim().replaceAll(/\s+/g, ' ')}`);
    }
  };
  /** The strings that an expression in the page can turn into. */
  const values = node => {
    if (ts.isStringLiteralLike(node)) {
      report(node, node.text);
    } else if (ts.isTemplateExpression(node)) {
      report(node, node.head.text);
      for (const span of node.templateSpans) {
        report(node, span.literal.text);
        values(span.expression);
      }
    } else if (ts.isConditionalExpression(node)) {
      values(node.whenTrue);
      values(node.whenFalse);
    } else if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) {
        values(node.left);
      }
      values(node.right);
    } else if (ts.isParenthesizedExpression(node)) {
      values(node.expression);
    }
  };
  const visit = node => {
    if (ts.isJsxText(node)) {
      report(node, node.text);
    } else if (
      ts.isJsxExpression(node) &&
      node.expression &&
      (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))
    ) {
      values(node.expression);
    } else if (
      ts.isJsxAttribute(node) &&
      spoken.has(node.name.getText()) &&
      node.initializer
    ) {
      values(
        ts.isJsxExpression(node.initializer)
          ? node.initializer.expression
          : node.initializer
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

test('the settings of plugins write no English of their own', () => {
  const found = readdirSync(src)
    .filter(name => name.endsWith('.tsx'))
    .flatMap(literals)
    // Names, units and example addresses are the same in every language.
    .filter(
      line => !/ (AFFiNE|ID|kB|MB|ms|https:\/\/example\.org\/\S*)$/.test(line)
    );
  assert.deepEqual(found, []);
});

test('the plugin settings are translated for Persian, Arabic and Chinese', () => {
  const read = language =>
    JSON.parse(
      readFileSync(
        new URL(`../../i18n/src/resources/${language}.json`, import.meta.url)
      )
    );
  const english = read('en');
  const keys = Object.keys(english).filter(key =>
    key.startsWith('com.affine.plugins.')
  );
  const holes = text => (text.match(/\{\{[^}]*\}\}/g) ?? []).toSorted();
  for (const language of ['fa', 'ar', 'zh-Hans']) {
    const texts = read(language);
    assert.deepEqual(
      keys.filter(
        key =>
          !texts[key] ||
          String(holes(texts[key])) !== String(holes(english[key]))
      ),
      [],
      language
    );
  }
});
