import type { EditorHost } from '@blocksuite/affine/std';

import { isPlainText, whenDrawn } from './caret';
import { PluginError } from './errors';
import {
  accepts,
  checkFunction,
  checkOptions,
  type DocHandle,
  Ordered,
  type Owner,
  type Page,
  refuseCells,
  type Registered,
  type TextRange,
} from './input-shared';

export type InputRule = {
  match: RegExp;
  flavours?: string[];
  priority?: number;
  replace(match: RegExpExecArray, at: TextRange): string | void;
};

/** The same expression, but only for text that ends at the caret. */
export function endingHere({ source, flags }: RegExp) {
  return new RegExp(`(?:${source})$`, flags.replaceAll(/[gym]/g, ''));
}

/** The line before the caret, and where it starts in the text. */
export function lineBefore(text: string, offset: number) {
  const start = text.lastIndexOf('\n', offset - 1) + 1;
  return { start, line: text.slice(start, offset) };
}

/**
 * Replace the range and leave the caret where it was in the text around it.
 * The write must have happened when `write` returns.
 */
export async function replaceTyped(
  page: Page,
  note: EditorHost,
  { blockId, offset, length }: TextRange,
  expected: string,
  owner: Owner,
  write: (doc: DocHandle) => void
) {
  await whenDrawn(note);
  const doc = await owner.open(note.store.id);
  const read = () =>
    note.store.getBlock(blockId)?.model.text?.yText.toString() ?? '';
  const before = read();
  owner.checkWrite();
  if (
    !note.isConnected ||
    before.slice(offset, offset + length) !== expected ||
    !isPlainText(note, blockId, offset, length)
  ) {
    return false;
  }
  const caret = page.caret(note);
  const rest = before.length - (caret?.offset ?? 0);
  doc.transact(() => write(doc));
  const after = read();
  // Unless the plugin has moved the caret or taken the block apart.
  if (
    caret?.id === blockId &&
    caret.offset >= offset + length &&
    after.length >= rest &&
    after.slice(after.length - rest) === before.slice(before.length - rest)
  ) {
    const { workspace, doc } = caret.at;
    page.select(note, [
      { workspace, doc, id: blockId, offset: after.length - rest, length: 0 },
    ]);
  }
  return true;
}

/** Replacements of text that the user types on this device. */
export class InputRules {
  private readonly rules = new Ordered<
    Registered<{ match: RegExp; replace: InputRule['replace'] }>
  >();

  constructor(private readonly page: () => Page | undefined) {}

  get any() {
    return this.rules.all.length > 0;
  }

  add(options: InputRule, owner: Owner) {
    const { match, replace } = options;
    if (!(match instanceof RegExp)) {
      throw new PluginError('invalid', 'Expected match to be a RegExp');
    }
    checkFunction(replace, 'replace');
    const checked = checkOptions(options);
    refuseCells(checked);
    return this.rules.add({
      ...checked,
      owner,
      match: endingHere(match),
      replace: owner.lifetime.timed('editor:rule', (...args) =>
        replace(...args)
      ),
    });
  }

  typed(note: EditorHost) {
    const page = this.page();
    const caret = page?.caret(note);
    if (!page || !caret?.at.writable) {
      return;
    }
    const { start, line } = lineBefore(caret.text, caret.offset);
    for (const rule of this.rules.all) {
      const match = accepts(rule, [caret.at]) ? rule.match.exec(line) : null;
      if (!match?.[0]) {
        continue;
      }
      const [text] = match;
      const at: TextRange = {
        docId: caret.at.doc,
        blockId: caret.id,
        flavour: caret.at.flavour,
        offset: start + match.index,
        length: text.length,
      };
      if (!isPlainText(note, at.blockId, at.offset, at.length)) {
        continue;
      }
      let value: unknown;
      try {
        value = rule.replace(match, { ...at });
      } catch {
        // `timed` has reported it.
        continue;
      }
      const { lifetime } = rule.owner;
      if (value === undefined) {
        continue;
      }
      if (typeof value !== 'string') {
        lifetime.report(
          'editor:rule',
          new PluginError('invalid', 'An input rule returns text at once')
        );
        continue;
      }
      replaceTyped(page, note, at, text, rule.owner, doc =>
        doc.replaceText(at.blockId, at.offset, at.length, value, {
          inherit: 'replaced',
        })
      ).catch(error => lifetime.report('editor:rule', error));
      return;
    }
  }
}
