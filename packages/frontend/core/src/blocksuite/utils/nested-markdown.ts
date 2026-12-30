import type { BlockSnapshot, Schema } from '@blocksuite/affine/store';

export const INDENT = /^(?: {4}| {0,3}\t)/;
export const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

const RULE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const ITEM_TEXT =
  /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)(?:(?=>|(?:[-*+]|#{1,6})(?:\s|$)|(?:([-*_])\s*)(?:\2\s*){2,}$)|(\d{1,9})(?=[.)](?:\s|$)))/;

/**
 * Nothing but text can follow the marker of a list item, as in `* 2024. A year`.
 * Standard Markdown would read that as a list in an empty item.
 */
const escapeItemText = (line: string) =>
  RULE.test(line) ? line : line.replace(ITEM_TEXT, '$1$3\\');

/** The line that ends a construct in which indentation is part of the text. */
export function getEnd(line: string): RegExp | undefined {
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
 */
function splitNestedMarkdown(markdown: string): Section[] {
  const sections: Section[] = [];
  let section: Section = { own: [], nested: [] };
  let end: RegExp | undefined;
  // Whether the lines above are standard Markdown, in which a nested item is
  // indented by less than four spaces.
  let isStandard = false;
  // Whether that line is part of a list item.
  let inItem = false;
  const next = () => {
    sections.push(section);
    section = { own: [], nested: [] };
    isStandard = false;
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
        // The Markdown of a nested block can start with an indented blank line.
        section.own.push('');
        inItem = false;
      }
      continue;
    }
    if (INDENT.test(line) && !isStandard) {
      section.nested.push(line.replace(INDENT, ''));
      continue;
    }
    if (
      section.nested.length ||
      // A paragraph follows a list item without a blank line.
      (inItem && /^\S/.test(line) && !LIST_ITEM.test(line))
    ) {
      next();
    }
    section.own.push(escapeItemText(line));
    if (/^\S/.test(line)) isStandard = false;
    else if (inItem && LIST_ITEM.test(line)) isStandard = true;
    inItem ||= LIST_ITEM.test(line);
    end = getEnd(line);
  }
  next();
  return sections;
}

/** Convert such Markdown. `convert` receives Markdown without nested blocks. */
export async function convertNestedMarkdown(
  markdown: string,
  convert: (markdown: string) => Promise<BlockSnapshot[]>
): Promise<BlockSnapshot[]> {
  const blocks: BlockSnapshot[] = [];
  for (const { own, nested } of splitNestedMarkdown(markdown)) {
    const text = own.join('\n');
    if (text.trim()) blocks.push(...(await convert(text)));
    if (!nested.length) continue;
    const children = await convertNestedMarkdown(nested.join('\n'), convert);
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
