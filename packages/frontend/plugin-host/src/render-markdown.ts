import type { BlockSnapshot } from '@blocksuite/affine/store';

import { PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';

export type MarkdownLink =
  | { url: string; doc?: undefined; block?: undefined }
  | { url?: undefined; doc: string; block?: string };
export type MarkdownReader = {
  read(markdown: string): Promise<BlockSnapshot[]>;
  dispose(): void;
};
type Delta = { insert?: unknown; attributes?: Record<string, unknown> };
type Links = WeakMap<Element, MarkdownLink>;
type Context = {
  links: Links;
  title(id: string): string | undefined;
  /** The note of this workspace that an address leads to. */
  resolve(url: string): MarkdownLink | undefined;
};

const styles = `
.ext-markdown{line-height:1.6;overflow-wrap:anywhere;color:var(--affine-text-primary-color)}
.ext-markdown>:first-child{margin-top:0}
.ext-markdown>:last-child{margin-bottom:0}
.ext-markdown :is(p,ul,ol,pre,blockquote,table){margin:0 0 .6em}
.ext-markdown p{white-space:pre-wrap}
.ext-markdown :is(h1,h2,h3,h4,h5,h6){margin:1em 0 .4em;line-height:1.3;font-weight:600}
.ext-markdown h1{font-size:1.5em}.ext-markdown h2{font-size:1.3em}.ext-markdown h3{font-size:1.15em}
.ext-markdown :is(h4,h5,h6){font-size:1em}
.ext-markdown ul{list-style:disc}.ext-markdown ol{list-style:decimal}
.ext-markdown :is(ul,ol){padding-inline-start:1.6em}
.ext-markdown li[data-task]{list-style:none}
.ext-markdown li[data-task]>input{-webkit-appearance:auto;appearance:auto;margin:0 .5em 0 0;margin-inline:-1.3em .4em}
.ext-markdown :is(code,pre){font-family:var(--affine-font-code-family,monospace);font-size:.92em;border-radius:4px;background:var(--affine-background-code-block,rgba(127,127,127,.15))}
.ext-markdown code{padding:.1em .3em}
.ext-markdown pre{padding:.8em;overflow-x:auto;direction:ltr;text-align:left}
.ext-markdown pre code{padding:0;background:none}
.ext-markdown blockquote{padding-inline-start:.9em;border-inline-start:3px solid var(--affine-border-color,#8885)}
.ext-markdown [data-scroll]{overflow-x:auto;margin:0 0 .6em}
.ext-markdown table{border-collapse:collapse;margin:0}
.ext-markdown :is(th,td){padding:.3em .6em;border:1px solid var(--affine-border-color,#8885);text-align:start}
.ext-markdown a{color:var(--affine-link-color);cursor:pointer;text-decoration:underline}
.ext-markdown img{max-width:100%}
.ext-markdown hr{border:0;border-top:1px solid var(--affine-border-color,#8885);margin:1em 0}
`;

function make<K extends keyof HTMLElementTagNameMap>(
  name: K,
  ...children: (Node | string)[]
) {
  const element = document.createElement(name);
  element.append(...children);
  return element;
}

const deltasOf = (value: unknown) =>
  (value as { delta?: Delta[] } | undefined)?.delta ?? [];
const plain = (value: unknown) =>
  deltasOf(value)
    .map(({ insert }) => (typeof insert === 'string' ? insert : ''))
    .join('');

function linkTo(
  { links, resolve }: Context,
  target: MarkdownLink,
  ...content: Node[]
) {
  const link = (target.url !== undefined && resolve(target.url)) || {
    ...target,
  };
  const anchor = make('a', ...content);
  if (link.url === undefined) {
    // It has no address outside of the app.
    anchor.tabIndex = 0;
    anchor.setAttribute('role', 'link');
    anchor.dataset.doc = link.doc;
    if (link.block !== undefined) {
      anchor.dataset.block = link.block;
    }
  } else {
    if (!/^(?:https?|mailto):/i.test(link.url)) {
      return make('span', ...content);
    }
    anchor.href = link.url;
    anchor.rel = 'noopener noreferrer';
    anchor.target = '_blank';
  }
  links.set(anchor, link);
  return anchor;
}

const marks = [
  ['code', 'code'],
  ['bold', 'strong'],
  ['italic', 'em'],
  ['strike', 's'],
  ['underline', 'u'],
] as const;

function inline(context: Context, deltas: Delta[]) {
  return deltas.map(({ insert, attributes = {} }) => {
    const { reference, latex, link } = attributes;
    if (typeof latex === 'string') {
      return make('code', latex);
    }
    if (reference && typeof reference === 'object') {
      const { pageId, title, params } = reference as {
        pageId: string;
        title?: string;
        params?: { blockIds?: string[] };
      };
      const text = title ?? context.title(pageId) ?? pageId;
      const block = params?.blockIds?.[0];
      return linkTo(
        context,
        { doc: pageId, ...(block !== undefined && { block }) },
        document.createTextNode(text)
      );
    }
    let node: Node = document.createTextNode(
      typeof insert === 'string' ? insert : ''
    );
    for (const [mark, tag] of marks) {
      if (attributes[mark]) {
        node = make(tag, node);
      }
    }
    return typeof link === 'string'
      ? linkTo(context, { url: link }, node)
      : node;
  });
}

function table({ props }: BlockSnapshot, context: Context) {
  type Line = { rowId: string; columnId: string; order: string };
  const sorted = (value: unknown) =>
    (Object.values(value ?? {}) as Line[]).sort((a, b) =>
      a.order < b.order ? -1 : 1
    );
  const cells = (props.cells ?? {}) as Record<string, { text?: unknown }>;
  const [head, ...rows] = sorted(props.rows).map(({ rowId }, index) => {
    const line = sorted(props.columns).map(({ columnId }) => {
      const cell = make(
        index ? 'td' : 'th',
        ...inline(context, deltasOf(cells[`${rowId}:${columnId}`]?.text))
      );
      cell.dir = 'auto';
      return cell;
    });
    return make('tr', ...line);
  });
  const element = make('table');
  if (head) {
    element.append(make('thead', head), make('tbody', ...rows));
  }
  const scroll = make('div', element);
  scroll.dataset.scroll = '';
  return scroll;
}

const isList = ({ flavour }: BlockSnapshot) => flavour === 'affine:list';
const isOrdered = (block: BlockSnapshot) => block.props.type === 'numbered';

/** Lines of one list are separate blocks. */
function group(blocks: BlockSnapshot[]) {
  const groups: BlockSnapshot[][] = [];
  for (const block of blocks) {
    const last = groups.at(-1)?.[0];
    if (
      last &&
      isList(last) &&
      isList(block) &&
      isOrdered(last) === isOrdered(block)
    ) {
      groups.at(-1)?.push(block);
    } else {
      groups.push([block]);
    }
  }
  return groups;
}

function list(items: BlockSnapshot[], context: Context) {
  const element = make(isOrdered(items[0]) ? 'ol' : 'ul');
  const { order } = items[0].props;
  if (element instanceof HTMLOListElement && typeof order === 'number') {
    element.start = order;
  }
  for (const { props, children } of items) {
    const item = make('li', ...inline(context, deltasOf(props.text)));
    item.dir = 'auto';
    if (props.type === 'todo') {
      const box = make('input');
      box.type = 'checkbox';
      box.toggleAttribute('checked', !!props.checked);
      box.disabled = true;
      item.dataset.task = '';
      item.prepend(box);
    }
    item.append(...draw(children, context));
    element.append(item);
  }
  return element;
}

function single(block: BlockSnapshot, context: Context): Node[] {
  const { flavour, props, children } = block;
  const content = () => inline(context, deltasOf(props.text));
  switch (flavour) {
    case 'affine:divider':
      return [make('hr')];
    case 'affine:table':
      return [table(block, context)];
    case 'affine:code': {
      const code = make('code', plain(props.text));
      if (typeof props.language === 'string') {
        code.dataset.language = props.language;
      }
      const box = make('pre', code);
      // Keyboards scroll what has the focus.
      box.tabIndex = 0;
      return [box];
    }
    case 'affine:latex':
      return [make('pre', make('code', String(props.latex ?? '')))];
    case 'affine:image': {
      const url = String(props.url ?? '');
      const alt = String(props.caption ?? '') || url;
      if (!url.startsWith('data:image/')) {
        // Loading it would tell its server who reads this, and when.
        const text = document.createTextNode(alt);
        return [make('p', linkTo(context, { url }, text))];
      }
      const image = make('img');
      image.src = url;
      image.alt = String(props.caption ?? '');
      return [make('p', image)];
    }
    default: {
      const type = String(props.type ?? 'text');
      const isHeading = /^h[1-6]$/.test(type);
      const line = make(isHeading ? (type as 'h1') : 'p', ...content());
      line.dir = 'auto';
      if (!line.hasChildNodes() && typeof props.url === 'string') {
        const { url } = props;
        const text = String(props.title || url);
        line.append(linkTo(context, { url }, document.createTextNode(text)));
      }
      // The line around a custom block has the text of that block.
      const below = draw(
        children.filter(({ flavour }) => flavour.startsWith('affine:')),
        context
      );
      const lines = [...(line.hasChildNodes() ? [line] : []), ...below];
      return type === 'quote' || flavour === 'affine:callout'
        ? [make('blockquote', ...lines)]
        : lines;
    }
  }
}

function draw(blocks: BlockSnapshot[], context: Context): Node[] {
  return group(blocks).flatMap(blocks =>
    isList(blocks[0]) ? [list(blocks, context)] : single(blocks[0], context)
  );
}

/** What did not change stays, and with it what the user has selected. */
function replaceNodes(root: Element, nodes: Node[]) {
  const old = [...root.childNodes];
  const next = nodes.map((node, index) =>
    old[index]?.isEqualNode(node) ? old[index] : node
  );
  const used = new Set(next);
  old.filter(node => !used.has(node)).forEach(node => node.remove());
  let at = root.firstChild;
  for (const node of next) {
    if (node === at) {
      at = at.nextSibling;
    } else {
      root.insertBefore(node, at);
    }
  }
}

type Options = { onLink?: (link: MarkdownLink) => void };

/** Shows Markdown that can still grow. Whatever it contains, nothing runs. */
export function markdownView(
  el: Element,
  markdown: string,
  { onLink }: Options,
  {
    lifetime,
    open,
    title,
    resolve,
    follow,
  }: {
    lifetime: Lifetime;
    open(): Promise<MarkdownReader>;
    title: Context['title'];
    resolve: Context['resolve'];
    follow(link: MarkdownLink): void;
  }
) {
  lifetime.assertActive();
  const check = (value: unknown) => {
    if (typeof value !== 'string') {
      throw new PluginError('invalid', 'Expected text');
    }
    return value;
  };
  let wanted = check(markdown);
  let shown: string | undefined;
  let isRunning = false;
  let reader: Promise<MarkdownReader> | undefined;
  let endPause = () => {};
  const links: Links = new WeakMap();
  const root = make('div');
  root.className = 'ext-markdown';
  // In here it also works in a shadow root.
  const style = make('style', styles);
  // Until the converter is there.
  const first = make('p', wanted);
  first.dir = 'auto';
  root.append(first);
  const controller = new AbortController();
  const { signal } = controller;

  const visit = (event: Event) => {
    const target = event.target instanceof Element ? event.target : null;
    const link = links.get(target?.closest('a') as Element);
    if (!link) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    invoke(
      () => (onLink ? onLink({ ...link }) : follow(link)),
      'Markdown link failed'
    );
  };
  root.addEventListener('click', visit, { signal });
  root.addEventListener(
    'keydown',
    event => {
      const { target } = event;
      if (
        event.key === 'Enter' &&
        target instanceof HTMLAnchorElement &&
        !target.href
      ) {
        visit(event);
      }
    },
    { signal }
  );

  const run = async () => {
    if (isRunning) {
      return;
    }
    isRunning = true;
    try {
      while (shown !== wanted && !signal.aborted) {
        const text = wanted;
        const start = performance.now();
        try {
          reader ??= open();
          const blocks = await (await reader).read(text);
          if (signal.aborted) {
            return;
          }
          replaceNodes(root, draw(blocks, { links, title, resolve }));
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          console.error('Failed to read Markdown', error);
          const line = make('p', text);
          line.dir = 'auto';
          root.replaceChildren(line);
        }
        shown = text;
        if (shown !== wanted) {
          // A long text that grows word by word leaves time for other work.
          const pause = Math.max(16, 2 * (performance.now() - start));
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, pause);
            endPause = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      }
    } finally {
      isRunning = false;
    }
  };

  el.append(style, root);
  run().catch(console.error);
  const { dispose } = lifetime.add(() => {
    controller.abort();
    endPause();
    style.remove();
    root.remove();
    reader?.then(
      reader => reader.dispose(),
      () => {}
    );
  }, 'markdown');
  return {
    dispose,
    update(markdown: string) {
      if (signal.aborted) {
        throw new PluginError('closed', 'Disposed view');
      }
      wanted = check(markdown);
      run().catch(console.error);
    },
  };
}
