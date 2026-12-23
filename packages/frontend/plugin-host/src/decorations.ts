import type { EditorHost } from '@blocksuite/affine/std';

import { errorText, PluginError } from './errors';
import { type Disposable, invoke, type Lifetime } from './lifetime';
import { addStyle } from './ui';

const tones = {
  accent: ['blue', '#003c67', '#daf0ff'],
  warning: ['yellow', '#644400', '#ffedbc'],
  success: ['green', '#205733', '#d2f6d9'],
  error: ['red', '#a52a2a', '#ffe1e1'],
  muted: ['grey', '#777', '#ececec'],
};
const looks = ['fill', 'text', 'underline', 'wavy'] as const;
type Look = { tone?: keyof typeof tones; look?: (typeof looks)[number] };
type Decorated = { start: number; end: number; data?: unknown } & Look;
/** The line of text that is decorated. */
type Line = {
  docId: string;
  blockId: string;
  flavour: string;
  /** Where the line starts in the text of the block, or -1 in a cell. */
  offset: number;
};
type Options = {
  ranges(text: string, at: Line): Iterable<Decorated>;
  click?(text: string, at: Line & Decorated): void;
} & Look;
type Drawn = { range: Range; key: string; item: Decorated };
type Attached = { stop(): void; refresh(ids?: Set<string>): void };
type Attach = (editor: EditorHost) => Attached;
type RichText = HTMLElement & { yText?: unknown };
type VLine = Element & { startOffset?: number };

const lookKey = ({ tone = 'accent', look = 'fill' }: Look) => {
  if (!Object.hasOwn(tones, tone) || !looks.includes(look)) {
    throw new PluginError('invalid', `Unknown tone or look: ${tone}, ${look}`);
  }
  return `${tone}-${look}`;
};

function css({ tone = 'accent', look = 'fill' }: Look) {
  const [color, fg, bg] = tones[tone];
  const front = `var(--affine-v2-text-highlight-fg-${color},${fg})`;
  switch (look) {
    case 'fill':
      return `color:${front};background-color:var(--affine-v2-text-highlight-bg-${color},${bg})`;
    case 'text':
      return `color:${front}`;
    default:
      return `text-decoration:underline ${look === 'wavy' ? 'wavy' : 'solid'} ${front}`;
  }
}

function lineOf(editor: EditorHost, line: VLine): Line | undefined {
  const { blockId } =
    line.closest<HTMLElement>('[data-block-id]')?.dataset ?? {};
  const model = blockId && editor.store.getBlock(blockId)?.model;
  if (!model) {
    return;
  }
  // A cell or a caption has a text of its own.
  const text = line.closest<RichText>('rich-text')?.yText;
  return {
    docId: editor.store.id,
    blockId,
    flavour: model.flavour,
    offset: text && text === model.text?.yText ? (line.startOffset ?? 0) : -1,
  };
}

// Rich text can span many styled DOM nodes. Keep coordinates in UTF-16 and
// treat noneditable inline objects as boundary characters. Line numbers and
// other things that a renderer draws are no text.
function rangesFor(line: Element, options: Options, at: Line): Drawn[] {
  const nodes: { text: Text; start: number; end: number }[] = [];
  let content = '';
  for (const el of line.querySelectorAll(
    '[data-v-text="true"],[data-v-embed="true"]'
  )) {
    if (el.matches('[data-v-embed]')) {
      content += '\uFFFC';
      continue;
    }
    if (el.closest('[data-v-embed="true"]')) {
      continue;
    }
    const text = [...el.childNodes].find(node => node instanceof Text);
    // An empty line has a character that the caret needs.
    if (!text?.length || /^[\u200B\u200C]$/.test(text.data)) {
      continue;
    }
    const object = el.closest('[contenteditable="false"]');
    if (object && line.contains(object)) {
      content += '\uFFFC'.repeat(text.length);
      continue;
    }
    const start = content.length;
    content += text.data;
    nodes.push({ text, start, end: content.length });
  }
  const ranges: Drawn[] = [];
  let i = 0;
  let boundary = 0;
  for (const item of options.ranges(content, { ...at })) {
    const { start, end } = item;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < boundary ||
      start >= end ||
      end > content.length ||
      content.slice(start, end).includes('\uFFFC')
    ) {
      throw new PluginError(
        'invalid',
        'Expected ordered, non-overlapping text ranges'
      );
    }
    boundary = end;
    while (nodes[i] && nodes[i].end <= start) {
      i++;
    }
    const first = nodes[i];
    while (nodes[i] && nodes[i].end < end) {
      i++;
    }
    const last = nodes[i];
    const range = new Range();
    range.setStart(first.text, start - first.start);
    range.setEnd(last.text, end - last.start);
    const { tone = options.tone, look = options.look } = item;
    const drawn = { ...item, tone, look };
    ranges.push({ range, key: lookKey(drawn), item: drawn });
  }
  return ranges;
}

function observe(
  editor: EditorHost,
  highlight: (item: Drawn) => Highlight,
  options: Options,
  report: (error: unknown) => void
): Attached {
  const lines = new Map<Element, { at: Line; ranges: Drawn[] }>();
  const clear = (line: Element) => {
    for (const item of lines.get(line)?.ranges ?? []) {
      highlight(item).delete(item.range);
    }
    lines.delete(line);
  };
  const update = (line: Element) => {
    clear(line);
    if (line.closest('editor-host') !== editor || !line.closest('rich-text')) {
      return;
    }
    const at = lineOf(editor, line);
    if (!at) {
      return;
    }
    invoke(
      () => {
        const ranges = rangesFor(line, options, at);
        if (ranges.length) {
          lines.set(line, { at, ranges });
        }
        for (const item of ranges) {
          highlight(item).add(item.range);
        }
      },
      'Text decoration failed',
      report
    );
  };
  const observer = new MutationObserver(mutations => {
    const dirty = new Set<Element>();
    for (const mutation of mutations) {
      const el =
        mutation.target instanceof Element
          ? mutation.target
          : mutation.target.parentElement;
      const line = el?.closest('v-line');
      if (line) {
        dirty.add(line);
      }
      for (const node of [...mutation.removedNodes, ...mutation.addedNodes]) {
        if (!(node instanceof Element)) {
          continue;
        }
        if (node.matches('v-line')) {
          dirty.add(node);
        }
        for (const child of node.querySelectorAll('v-line')) {
          dirty.add(child);
        }
      }
    }
    dirty.forEach(update);
  });
  editor.querySelectorAll('v-line').forEach(update);
  observer.observe(editor, {
    childList: true,
    characterData: true,
    subtree: true,
  });
  const click = (event: MouseEvent) => {
    if (
      event.button ||
      event.shiftKey ||
      event.ctrlKey ||
      event.metaKey ||
      !(event.target instanceof Element) ||
      !getSelection()?.isCollapsed
    ) {
      return;
    }
    const line = event.target.closest('v-line');
    const found = line && lines.get(line);
    if (!found) {
      return;
    }
    for (const { range, item } of found.ranges) {
      if (
        [...range.getClientRects()].some(
          b =>
            b.left <= event.clientX &&
            event.clientX <= b.right &&
            b.top <= event.clientY &&
            event.clientY <= b.bottom
        )
      ) {
        invoke(
          () => options.click?.(range.toString(), { ...found.at, ...item }),
          'Decoration click failed',
          report
        );
        break;
      }
    }
  };
  if (options.click) {
    editor.addEventListener('click', click);
  }
  return {
    refresh(ids) {
      for (const line of editor.querySelectorAll('v-line')) {
        if (!ids || ids.has(lineOf(editor, line)?.blockId ?? '')) {
          update(line);
        }
      }
    },
    stop() {
      editor.removeEventListener('click', click);
      observer.disconnect();
      for (const line of lines.keys()) {
        clear(line);
      }
    },
  };
}

type Token = Disposable & {
  /** Whether this browser can show decorations at all. */
  readonly supported: boolean;
  refresh(blockIds?: string | string[]): void;
};

export class Decorations {
  private readonly editors = new Map<EditorHost, Map<Attach, Attached>>();
  private readonly providers = new Set<Attach>();

  mount(editor: EditorHost) {
    const attached = new Map<Attach, Attached>();
    this.editors.set(editor, attached);
    for (const provider of this.providers) {
      attached.set(provider, provider(editor));
    }
    return () => {
      this.editors.delete(editor);
      for (const { stop } of attached.values()) {
        stop();
      }
      attached.clear();
    };
  }

  register(lifetime: Lifetime, options: Options): Token {
    lifetime.assertActive();
    lookKey(options);
    if (
      typeof CSS === 'undefined' ||
      !CSS.highlights ||
      typeof Highlight === 'undefined'
    ) {
      return { supported: false, dispose() {}, refresh() {} };
    }
    const id = 'ext-' + crypto.randomUUID();
    const highlights = new Map<string, Highlight>();
    const styles: Disposable[] = [];
    // One for each look, and only for those that are used.
    const highlight = ({ key, item }: Drawn) => {
      let found = highlights.get(key);
      if (!found) {
        found = new Highlight();
        highlights.set(key, found);
        styles.push(
          addStyle(lifetime, `::highlight(${id}-${key}) {${css(item)}}`)
        );
        CSS.highlights.set(`${id}-${key}`, found);
      }
      return found;
    };
    // It runs for every line and key, so report the same failure only once.
    let known: string | undefined;
    const report = (error: unknown) => {
      const text = errorText(error);
      if (text !== known) {
        known = text;
        lifetime.report('decorateText', error);
      }
    };
    const attach: Attach = editor =>
      observe(editor, highlight, options, report);
    this.providers.add(attach);
    const { dispose } = lifetime.add(() => {
      this.providers.delete(attach);
      for (const attached of this.editors.values()) {
        attached.get(attach)?.stop();
        attached.delete(attach);
      }
      for (const key of highlights.keys()) {
        CSS.highlights.delete(`${id}-${key}`);
      }
      styles.forEach(style => style.dispose());
    }, 'text-decoration');
    for (const [editor, attached] of this.editors) {
      attached.set(attach, attach(editor));
    }
    return {
      supported: true,
      dispose,
      refresh: blockIds => {
        lifetime.assertActive();
        const ids = blockIds === undefined ? undefined : [blockIds].flat();
        for (const attached of this.editors.values()) {
          attached.get(attach)?.refresh(ids && new Set(ids));
        }
      },
    };
  }
}
