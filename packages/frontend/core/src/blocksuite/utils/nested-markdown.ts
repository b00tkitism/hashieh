import type { BlockSnapshot, Schema } from '@blocksuite/affine/store';

const INDENT = /^(?: {4}| {0,3}\t)/;
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

/** The line that ends a construct in which indentation is part of the text. */
function getEnd(line: string): RegExp | undefined {
  const fence = line.match(/^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/)?.[1];
  if (fence) return new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`);
  if (/^ {0,3}\$\$\s*$/.test(line)) return /\$\$\s*$/;
  if (/^ {0,3}<[a-z!/]/i.test(line)) return /^\s*$/;
  return;
}

type Section = { own: string[]; nested: string[] };

/**
 * Split Markdown in which every nested block is indented by four spaces, as
 * `parsePageDoc` writes it for the AI. Standard Markdown cannot nest a block in
 * a paragraph, and reads `* one\n    two` as one item of two lines.
 *
 * `continuations` are the lines that are known to continue the list item above.
 */
export function splitNestedMarkdown(
  markdown: string,
  continuations: ReadonlySet<string> = new Set()
): Section[] {
  const sections: Section[] = [];
  let section: Section = { own: [], nested: [] };
  let end: RegExp | undefined;
  // The last line with text, if it belongs to the section itself.
  let above = '';
  // Whether that line is part of a list item.
  let inItem = false;
  const next = () => {
    sections.push(section);
    section = { own: [], nested: [] };
    above = '';
    inItem = false;
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (end) {
      section.own.push(line);
      if (end.test(line)) end = undefined;
      continue;
    }
    if (!line.trim()) {
      if (section.nested.length) {
        section.nested.push(line.replace(INDENT, ''));
      } else {
        section.own.push(line);
        inItem = false;
      }
      continue;
    }
    // Under a line with a smaller indentation this is standard Markdown.
    if (INDENT.test(line) && !/^\s+\S/.test(above)) {
      section.nested.push(line.replace(INDENT, ''));
      continue;
    }
    if (
      section.nested.length ||
      // A paragraph follows a list item without a blank line.
      (inItem &&
        /^\S/.test(line) &&
        !LIST_ITEM.test(line) &&
        !continuations.has(line.trim()))
    ) {
      next();
    }
    section.own.push(line);
    above = line;
    inItem ||= LIST_ITEM.test(line);
    end = getEnd(line);
  }
  next();
  return sections;
}

/** Convert such Markdown. `convert` receives Markdown without nested blocks. */
export async function convertNestedMarkdown(
  markdown: string,
  convert: (markdown: string) => Promise<BlockSnapshot[]>,
  continuations?: ReadonlySet<string>
): Promise<BlockSnapshot[]> {
  const blocks: BlockSnapshot[] = [];
  for (const { own, nested } of splitNestedMarkdown(markdown, continuations)) {
    const text = own.join('\n');
    if (text.trim()) blocks.push(...(await convert(text)));
    if (!nested.length) continue;
    const children = await convertNestedMarkdown(
      nested.join('\n'),
      convert,
      continuations
    );
    (blocks.at(-1)?.children ?? blocks).push(...children);
  }
  return blocks;
}

/** Put every block that its parent does not accept, such as a table, after it. */
export function hoistInvalidChildren(
  blocks: BlockSnapshot[],
  schema: Schema
): BlockSnapshot[] {
  return blocks.flatMap(block => {
    const children = hoistInvalidChildren(block.children, schema);
    const accepted = (child: BlockSnapshot) =>
      schema.isValid(child.flavour, block.flavour);
    return [
      { ...block, children: children.filter(accepted) },
      ...children.filter(child => !accepted(child)),
    ];
  });
}
