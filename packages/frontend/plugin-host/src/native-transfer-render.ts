import type { Asset } from './convert';
import { abortable } from './lifetime';
import {
  largeTransfer,
  maxBytes,
  maxDepth,
  unavailableTransfer,
} from './native-transfer-types';

const pageWidth = 816;
const maxArea = 2 ** 24;
const maxSide = 16000;
const elements = new Set([
  'article',
  'section',
  'div',
  'figure',
  'figcaption',
  'p',
  'span',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'del',
  'ins',
  'small',
  'sub',
  'sup',
  'a',
  'blockquote',
  'ul',
  'ol',
  'li',
  'pre',
  'code',
  'kbd',
  'hr',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
]);

const pageCSS = [
  '*{box-sizing:border-box}',
  'html,body{background:white;color:#1b222d;margin:0;font:16px/1.55 sans-serif}',
  'body{width:816px;padding:48px;overflow-wrap:anywhere}',
  'h1,h2,h3,h4,h5,h6{line-height:1.25;break-after:avoid}',
  'h1{font-size:30px}h2{font-size:25px}h3{font-size:21px}',
  'li,p{margin:0 0 .45em}a{color:#145ac4;text-decoration:underline}',
  'blockquote{border-inline-start:3px solid #64748b;margin:1em 0;padding-inline-start:1em}',
  'pre,code,kbd{white-space:pre-wrap;background:#f1f5f9;font-family:monospace}',
  'pre{padding:1em}table{border-collapse:collapse;max-width:100%}',
  'td,th{border:1px solid #bcc4d0;padding:.4em}',
  'img{max-width:100%;height:auto}figure{margin:1em 0;break-inside:avoid}',
  '@media print{body{width:auto;padding:0}}',
].join('\n');

async function populate(
  root: Document,
  html: string,
  assets: Asset[],
  signal: AbortSignal,
  urls: string[]
) {
  // Template contents stay inert. Rebuild only supported semantic elements,
  // with no source URLs, inline styles, event handlers or extension markup.
  const source = root.createElement('template');
  source.innerHTML = html;
  const images: HTMLImageElement[] = [];
  const files = new Map(assets.map(asset => [asset.path, asset.blob]));
  const style = root.createElement('style');
  style.textContent = pageCSS;
  root.head.append(style);
  root.body.dir = 'auto';
  let nodes = 0;
  function copy(node: Node, parent: HTMLElement, depth: number) {
    if (depth > maxDepth * 2 || ++nodes > 50000) throw largeTransfer();
    if (node.nodeType === 3) {
      parent.append(root.createTextNode(node.textContent ?? ''));
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.localName;
    if (
      [
        'script',
        'style',
        'head',
        'title',
        'link',
        'meta',
        'iframe',
        'video',
        'audio',
        'svg',
        'object',
        'embed',
        'template',
        'noscript',
      ].includes(tag)
    )
      return;
    if (tag === 'input' && element.getAttribute('type') === 'checkbox') {
      parent.append(
        root.createTextNode(element.hasAttribute('checked') ? '☑ ' : '☐ ')
      );
      return;
    }
    if (tag === 'img') {
      const file = files.get(element.getAttribute('src') ?? '');
      if (!file || !/^image\/(?:jpeg|png|webp|gif)$/.test(file.type))
        throw unavailableTransfer();
      const image = root.createElement('img');
      const url = URL.createObjectURL(file);
      urls.push(url);
      image.src = url;
      parent.append(image);
      images.push(image);
      return;
    }
    let next = parent;
    if (elements.has(tag)) {
      next = root.createElement(tag);
      const dir = element.getAttribute('dir');
      if (dir === 'rtl' || dir === 'ltr') next.dir = dir;
      else if (
        [
          'li',
          'p',
          'h1',
          'h2',
          'h3',
          'h4',
          'h5',
          'h6',
          'td',
          'th',
          'blockquote',
        ].includes(tag)
      )
        next.dir = 'auto';
      if (tag === 'td' || tag === 'th') {
        for (const name of ['colspan', 'rowspan']) {
          const value = Number(element.getAttribute(name));
          if (Number.isInteger(value) && value >= 1 && value <= 100)
            next.setAttribute(name, String(value));
        }
      }
      parent.append(next);
    }
    for (const child of element.childNodes) copy(child, next, depth + 1);
  }
  for (const node of source.content.childNodes) copy(node, root.body, 0);
  await abortable(signal, Promise.all(images.map(image => image.decode())));
  if (!root.body.textContent?.trim() && !images.length)
    throw unavailableTransfer();
  if (root.fonts) await abortable(signal, root.fonts.ready);
}

async function png(canvas: HTMLCanvasElement) {
  const blob = await new Promise<Blob | null>(resolve =>
    canvas.toBlob(resolve, 'image/png')
  );
  if (!blob?.size) throw unavailableTransfer();
  if (blob.size > maxBytes) throw largeTransfer();
  return blob;
}

// The same html2canvas and PDF-lib pipeline as BlockSuite's ExportManager,
// on the authorized page alone. Capturing the live host can include a split
// editor, a connected preview, hidden titles or content added by a plugin.
async function imageOf(root: Document, pdf: boolean, signal: AbortSignal) {
  const width = Math.max(pageWidth, root.body.scrollWidth);
  const height = root.body.scrollHeight;
  if (
    height < 1 ||
    height > maxSide ||
    width > maxSide ||
    width * height > maxArea
  )
    throw largeTransfer();
  const drawing = (await import('html2canvas')).default;
  signal.throwIfAborted();
  const canvas = await drawing(root.body, {
    width,
    height,
    scale: 1,
    backgroundColor: '#ffffff',
    logging: false,
    allowTaint: false,
    useCORS: false,
    removeContainer: true,
    windowWidth: width,
    windowHeight: height,
  });
  try {
    signal.throwIfAborted();
    const image = await png(canvas);
    if (!pdf) return image;
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.create();
    const picture = await doc.embedPng(
      await abortable(signal, image.arrayBuffer())
    );
    const scale = Math.min(1, 14400 / Math.max(width, height));
    const page = doc.addPage([width * scale, height * scale]);
    page.drawImage(picture, {
      x: 0,
      y: 0,
      width: page.getWidth(),
      height: page.getHeight(),
    });
    signal.throwIfAborted();
    const bytes = await doc.save();
    if (bytes.length > maxBytes) throw largeTransfer();
    return new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' });
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export function pageRenderer(signal: AbortSignal) {
  const frame = document.createElement('iframe');
  frame.dataset.nativeTransfer = 'preview';
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  Object.assign(frame.style, {
    width: pageWidth + 'px',
    height: '1px',
    position: 'fixed',
    left: '-20000px',
    top: 0,
    border: 0,
    pointerEvents: 'none',
  });
  const urls: string[] = [];
  let printing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    window.removeEventListener('afterprint', clear);
    frame.remove();
    for (const url of urls.splice(0)) URL.revokeObjectURL(url);
    signal.removeEventListener('abort', clear);
  };
  return {
    async render(
      format: 'pdf' | 'png' | 'print',
      html: string,
      assets: Asset[]
    ) {
      signal.throwIfAborted();
      signal.addEventListener('abort', clear, { once: true });
      if (format === 'print')
        frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
      document.body.append(frame);
      const root = frame.contentDocument;
      if (!root || !frame.contentWindow) throw unavailableTransfer();
      // html2canvas waits on a nested frame's load handler. WebKit never
      // calls it from a sandbox. Keep printing sandboxed and disallow
      // scripts, forms and remote resources on both isolated documents.
      const policy = root.createElement('meta');
      policy.httpEquiv = 'Content-Security-Policy';
      policy.content =
        "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src blob: data:; frame-src about:; form-action 'none'; base-uri 'none'";
      root.head.append(policy);
      await populate(root, html, assets, signal, urls);
      signal.throwIfAborted();
      if (format === 'print') {
        if (typeof frame.contentWindow.print !== 'function')
          throw unavailableTransfer();
        return;
      }
      return imageOf(root, format === 'pdf', signal);
    },
    print() {
      signal.throwIfAborted();
      const view = frame.contentWindow;
      if (!view || !frame.isConnected) throw unavailableTransfer();
      // The browser owns the decision from here on. Some clients do not
      // dispatch afterprint, so never leave the frame around indefinitely.
      // WebKit can suppress script callbacks inside the sandbox. Listen
      // for completion on the containing window as well as the child.
      window.addEventListener('afterprint', clear, { once: true });
      view.addEventListener('afterprint', clear, { once: true });
      view.print();
      if (frame.isConnected) {
        printing = true;
        signal.removeEventListener('abort', clear);
        timer = setTimeout(clear, 60000);
      }
    },
    dispose() {
      if (!printing) clear();
    },
  };
}
