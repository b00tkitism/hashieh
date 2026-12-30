import type {
  BlockHtmlAdapterMatcher,
  BlockMarkdownAdapterMatcher,
  BlockPlainTextAdapterMatcher,
} from '@blocksuite/affine/shared/adapters';
import type { BlockSnapshot, ExtensionType } from '@blocksuite/affine/store';
import { createIdentifier } from '@blocksuite/global/di';

import {
  type BlockSpec,
  type Contributions,
  type CustomBlock,
  readProperties,
} from './contributions';
import { PluginError } from './errors';
import { assertSynchronous, type Lifetime } from './lifetime';
import { safeHTML } from './safe-html';

// The same as in BlockSuite, which would bring all of its converters along.
const markdownMatchers = createIdentifier<BlockMarkdownAdapterMatcher>(
  'BlockMarkdownAdapterMatcher'
);
const htmlMatchers = createIdentifier<BlockHtmlAdapterMatcher>(
  'BlockHtmlAdapterMatcher'
);
const textMatchers = createIdentifier<BlockPlainTextAdapterMatcher>(
  'BlockPlainTextAdapterMatcher'
);

const longest = 1_000_000;
const textKey = '$blocksuite:internal:text$';
type StoredText = { delta?: { insert?: unknown }[] };
const readText = ({ props }: BlockSnapshot) =>
  ((props.text as StoredText | undefined)?.delta ?? [])
    .map(({ insert }) => (typeof insert === 'string' ? insert : ''))
    .join('');
const newText = (value: string) => ({
  [textKey]: true,
  delta: value ? [{ insert: value }] : [],
});

type Place = {
  node: BlockSnapshot;
  parent: { node: BlockSnapshot } | null;
  index: number | null;
};

function call<T>(run: () => T, what: string): T | undefined {
  try {
    const result = run();
    assertSynchronous(result, what);
    return result;
  } catch (error) {
    console.error(`${what} failed`, error);
    return undefined;
  }
}

function checked(value: unknown): string {
  if (typeof value !== 'string') {
    throw new PluginError('invalid', 'Expected text');
  }
  if (value.length > longest) {
    throw new PluginError('limit', 'The text is too long');
  }
  return value;
}

/**
 * How copies, files and pasted text represent a custom block. Without a form of
 * its own, or if the plugin fails, it is the text that others see.
 */
export function blockAdapters(
  spec: BlockSpec,
  declarations: Contributions,
  lifetime: Lifetime
): ExtensionType {
  const { flavour } = spec;
  /**
   * The hidden line around a card, which holds the text for clients without it.
   * If someone changed the text there, it is a line like others. See `getMirror`
   * in the store of BlockSuite.
   */
  const lineOf = ({ node, parent, index }: Place) =>
    index === 0 &&
    parent?.node.flavour === 'affine:paragraph' &&
    (spec.editableText || readText(parent.node) === readText(node))
      ? parent.node
      : undefined;
  const write = (format: 'markdown' | 'html', place: Place) => {
    const convert = spec.export?.[format];
    if (!convert || lifetime.disposed) {
      return undefined;
    }
    return call(() => {
      const { node } = place;
      const shown = (spec.editableText && lineOf(place)) || node;
      const block: CustomBlock = {
        flavour,
        text: readText(shown),
        props: readProperties(spec, key => node.props[key]),
      };
      const result = checked(convert(block));
      return result.trim() ? result : undefined;
    }, `Export of ${flavour}`);
  };
  const matches = {
    flavour,
    fromMatch: ({ node }: { node: BlockSnapshot }) => node.flavour === flavour,
    toMatch: () => false,
    toBlockSnapshot: {},
  };

  const markdown: BlockMarkdownAdapterMatcher = {
    ...matches,
    toMatch: ({ node }) =>
      !!spec.import &&
      node.type === 'code' &&
      'lang' in node &&
      node.lang === spec.import.fence,
    toBlockSnapshot: {
      enter({ node }, { walkerContext }) {
        const siblings = (
          walkerContext.currentNode() as BlockSnapshot | undefined
        )?.children;
        const code = siblings?.at(-1);
        const source = 'value' in node ? node.value : '';
        // BlockSuite has made a code block of it. That stays if this fails.
        if (
          !siblings ||
          code?.flavour !== 'affine:code' ||
          readText(code) !== source ||
          lifetime.disposed
        ) {
          return;
        }
        const found = call(() => {
          const block = spec.import?.parse(source);
          assertSynchronous(block, 'Import');
          return block && { block, values: declarations.validateBlock(block) };
        }, `Import of ${flavour}`);
        if (!found || found.block.flavour !== flavour) {
          return;
        }
        const { text } = found.block;
        siblings[siblings.length - 1] = {
          type: 'block',
          id: code.id,
          flavour: 'affine:paragraph',
          props: { type: 'text', text: newText(text) },
          children: [
            {
              type: 'block',
              id: code.id + '-block',
              flavour,
              version: spec.version,
              props: {
                ...found.values,
                text: newText(spec.editableText ? '' : text),
              },
              children: [],
            },
          ],
        };
      },
    },
    fromBlockSnapshot: {
      enter(place, { walkerContext, deltaConverter }) {
        const value = write('markdown', place);
        const list = (
          walkerContext.currentNode() as { children?: object[] } | undefined
        )?.children;
        const line = lineOf(place);
        if (value !== undefined && list) {
          if (line) {
            // The line was written right before.
            list.pop();
          }
          // This is written as it is, whatever it contains.
          list.push({ type: 'html', value });
        } else if (!line && readText(place.node)) {
          const children = deltaConverter.deltaToAST([
            { insert: readText(place.node) },
          ]);
          list?.push({ type: 'paragraph', children });
        }
      },
    },
  };

  const html: BlockHtmlAdapterMatcher = {
    ...matches,
    fromBlockSnapshot: {
      enter(place, { walkerContext }) {
        const value = write('html', place);
        const nodes =
          value === undefined
            ? undefined
            : call(() => safeHTML(value), `Export of ${flavour}`);
        const line = lineOf(place);
        type Parent = { children?: object[] } | undefined;
        if (nodes?.length && line) {
          // The box around the line has the line first, then its children.
          (walkerContext.previousNode() as Parent)?.children?.splice(
            0,
            1,
            ...nodes
          );
          return;
        }
        const list = (walkerContext.currentNode() as Parent)?.children;
        if (nodes?.length) {
          list?.push(...nodes);
        } else if (!line && readText(place.node)) {
          const children = [{ type: 'text', value: readText(place.node) }];
          list?.push({
            type: 'element',
            tagName: 'p',
            properties: {},
            children,
          });
        }
      },
    },
  };

  const text: BlockPlainTextAdapterMatcher = {
    ...matches,
    fromBlockSnapshot: {
      enter(place, { textBuffer }) {
        if (!lineOf(place) && readText(place.node)) {
          textBuffer.content += readText(place.node) + '\n';
        }
      },
    },
  };

  return {
    setup(di) {
      di.addImpl(markdownMatchers(flavour), () => markdown);
      di.addImpl(htmlMatchers(flavour), () => html);
      di.addImpl(textMatchers(flavour), () => text);
    },
  };
}
