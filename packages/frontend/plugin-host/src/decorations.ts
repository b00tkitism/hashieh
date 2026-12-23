import { errorText, PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';
import { addStyle } from './ui';

type Options = {
  ranges(text: string): Iterable<{ start: number; end: number }>;
  tone?: 'accent' | 'warning' | 'success';
  click?(text: string): void;
};
type Attach = (editor: HTMLElement) => () => void;
const tones = {
  accent: ['blue', '#003c67', '#daf0ff'],
  warning: ['yellow', '#644400', '#ffedbc'],
  success: ['green', '#205733', '#d2f6d9'],
};

// Rich text can span many styled DOM nodes. Keep coordinates in UTF-16 and
// treat noneditable inline objects as a single boundary character.
function rangesFor(line: Element, options: Options) {
  const nodes: { text: Text; start: number; end: number }[] = [];
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  let content = '';
  let previous: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    const embed = text.parentElement?.closest('[contenteditable="false"]');
    if (embed && line.contains(embed)) {
      if (previous !== embed) {
        content += '\uFFFC';
      }
      previous = embed;
      continue;
    }
    if (text.length) {
      const start = content.length;
      content += text.data;
      nodes.push({ text, start, end: content.length });
    }
  }
  const ranges: Range[] = [];
  let i = 0;
  let boundary = 0;
  for (const { start, end } of options.ranges(content)) {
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
    ranges.push(range);
  }
  return ranges;
}

function observe(
  editor: HTMLElement,
  highlight: Highlight,
  options: Options,
  report: (error: unknown) => void
) {
  const lines = new Map<Element, Range[]>();
  const clear = (line: Element) => {
    for (const range of lines.get(line) ?? []) {
      highlight.delete(range);
    }
    lines.delete(line);
  };
  const update = (line: Element) => {
    clear(line);
    if (line.closest('editor-host') !== editor || !line.closest('rich-text')) {
      return;
    }
    invoke(
      () => {
        const ranges = rangesFor(line, options);
        if (ranges.length) {
          lines.set(line, ranges);
        }
        for (const range of ranges) {
          highlight.add(range);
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
    for (const range of (line && lines.get(line)) || []) {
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
          () => options.click?.(range.toString()),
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
  return () => {
    editor.removeEventListener('click', click);
    observer.disconnect();
    for (const line of lines.keys()) {
      clear(line);
    }
  };
}

export class Decorations {
  private readonly editors = new Map<HTMLElement, Map<Attach, () => void>>();
  private readonly providers = new Set<Attach>();

  mount(editor: HTMLElement) {
    const attached = new Map<Attach, () => void>();
    this.editors.set(editor, attached);
    for (const provider of this.providers) {
      attached.set(provider, provider(editor));
    }
    return () => {
      this.editors.delete(editor);
      for (const stop of attached.values()) {
        stop();
      }
      attached.clear();
    };
  }

  register(lifetime: Lifetime, options: Options) {
    lifetime.assertActive();
    if (
      typeof CSS === 'undefined' ||
      !CSS.highlights ||
      typeof Highlight === 'undefined'
    ) {
      return { dispose() {} };
    }
    const [color, fg, bg] = tones[options.tone ?? 'accent'];
    const name = 'ext-' + crypto.randomUUID();
    const highlight = new Highlight();
    const style = addStyle(
      lifetime,
      `::highlight(${name}) {
      color:var(--affine-v2-text-highlight-fg-${color},${fg});
      background-color:var(--affine-v2-text-highlight-bg-${color},${bg});
    }`
    );
    CSS.highlights.set(name, highlight);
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
    const token = lifetime.add(() => {
      this.providers.delete(attach);
      for (const attached of this.editors.values()) {
        attached.get(attach)?.();
        attached.delete(attach);
      }
      CSS.highlights.delete(name);
      style.dispose();
    }, 'text-decoration');
    for (const [editor, attached] of this.editors) {
      attached.set(attach, attach(editor));
    }
    return token;
  }
}
