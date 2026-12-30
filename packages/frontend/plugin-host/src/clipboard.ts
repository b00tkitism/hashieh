import { PluginError } from './errors';
import { abortable, bounded, Lifetime } from './lifetime';
import {
  callSignals,
  platformCall,
  platformError,
  readSource,
} from './platform-call';

type Content = { text?: string; html?: string; image?: Blob };

const unavailable = () =>
  new PluginError('unavailable', 'Clipboard unavailable');

const plainText = (text: string) => new Blob([text], { type: 'text/plain' });

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function isPNG(image: Blob) {
  const start = new Uint8Array(
    await image.slice(0, PNG_SIGNATURE.length).arrayBuffer()
  );
  return PNG_SIGNATURE.every((byte, i) => start[i] === byte);
}

async function loadSVG(image: Blob) {
  const img = new Image();
  // The tested WebKit does not load an SVG from a blob URL.
  img.src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(image);
  });
  await img.decode();
  return { source: img, ...(await svgSize(image, img)) };
}

// iOS cannot draw on a larger square canvas.
const MAX_SVG_SIDE = 4096;

// Without a fixed width and height, as Mermaid writes them, Chromium fits an
// SVG into 300 by 150 pixels, and WebKit ignores the side that is fixed. The
// view box has the size that the text in the picture is made for.
async function svgSize(image: Blob, img: HTMLImageElement) {
  const { documentElement: svg } = new DOMParser().parseFromString(
    await image.text(),
    'image/svg+xml'
  );
  if (svg instanceof SVGSVGElement) {
    // Undefined if the side depends on where the SVG is shown. Lengths such as
    // 7em are 0 here, because this document has no layout.
    const fixed = (css: string, { baseVal }: SVGAnimatedLength) => {
      if (css) {
        return css === 'auto' || css.endsWith('%')
          ? undefined
          : css.endsWith('px')
            ? parseFloat(css)
            : 0;
      }
      return baseVal.unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE
        ? undefined
        : baseVal.value;
    };
    const box = svg.viewBox.baseVal;
    const width = fixed(svg.style.width, svg.width);
    const height = fixed(svg.style.height, svg.height);
    const isOpen = width === undefined || height === undefined;
    if (isOpen && box?.width > 0 && box.height > 0) {
      const scale = Math.min(
        (width ?? 0) / box.width || (height ?? 0) / box.height || 1,
        MAX_SVG_SIDE / Math.max(box.width, box.height)
      );
      return {
        width: Math.max(1, Math.round(box.width * scale)),
        height: Math.max(1, Math.round(box.height * scale)),
      };
    }
  }
  return { width: img.naturalWidth, height: img.naturalHeight };
}

// createImageBitmap refuses damaged pictures. An <img> shows the part it can
// read, but it is the only way to draw an SVG.
async function loadBitmap(image: Blob) {
  const source = await createImageBitmap(image);
  return { source, width: source.width, height: source.height };
}

// Browsers accept no other picture format for writing. They report a damaged
// PNG in different ways or not at all, and plugins can label a picture
// wrongly, so this checks the content and not only the type.
async function toPNG(image: Blob) {
  try {
    const { source, width, height } = await (
      image.type.startsWith('image/svg+xml') ? loadSVG : loadBitmap
    )(image);
    if (await isPNG(image)) {
      return image.type === 'image/png'
        ? image
        : new Blob([image], { type: 'image/png' });
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')?.drawImage(source, 0, 0, width, height);
    const png = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, 'image/png')
    );
    if (!png) {
      throw new Error('The picture is empty or too large');
    }
    return png;
  } catch (error) {
    // Decoding does not say if a file on disk could not even be read.
    await readSource(image.arrayBuffer());
    throw new PluginError('invalid', 'Expected a picture', { cause: error });
  }
}

// The last write that has not finished. All plugins share one clipboard.
let unfinished: { cancel: () => void; settled: Promise<unknown> } | undefined;

// Must run during the user gesture. The picture can take a while to convert,
// and browsers do not put overlapping writes in order: a slow one could
// replace what the user copied after it. So a new write cancels the last one
// and hands over its own content only when that one can change nothing more.
async function writeItem(
  lifetime: Lifetime,
  content: Record<string, Blob | Promise<Blob>>,
  beforeRelease?: () => void
) {
  const last = unfinished;
  last?.cancel();
  const controller = new AbortController();
  const signal = callSignals(lifetime, controller.signal);
  const data: typeof content = {};
  for (const [type, value] of Object.entries(content)) {
    data[type] =
      last || value instanceof Promise
        ? abortable(
            signal,
            Promise.all([value, last?.settled]).then(([blob]) => {
              // Access can end while this write queues behind a previous one.
              beforeRelease?.();
              return blob;
            })
          )
        : value;
  }
  // A platform can reject the constructor or write synchronously. Observe
  // every pending item even when control never reaches Promise.all below.
  for (const value of Object.values(data)) {
    if (value instanceof Promise) value.catch(() => {});
  }
  const written = navigator.clipboard.write([new ClipboardItem(data)]);
  const current = {
    cancel: () => controller.abort(),
    // A cancelled write can settle before the one that it was waiting for.
    settled: Promise.allSettled([written, last?.settled]).then(() => {
      if (unfinished === current) {
        unfinished = undefined;
      }
    }),
  };
  unfinished = current;
  // Browsers hide why a picture failed, so also wait for it directly.
  await platformCall(
    lifetime,
    Promise.all([...Object.values(data), written]).then(() => undefined),
    signal
  );
}

/** Reserve a user-initiated write while the host rechecks access. Only
 * commit receives the text. A rejected review leaves the clipboard intact. */
export function reviewedClipboard() {
  const lifetime = new Lifetime();
  let deliver: ((blob: Blob) => void) | undefined;
  let cancel: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  return {
    accepted() {
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined')
        return;
      const body = new Promise<Blob>((resolve, reject) => {
        deliver = resolve;
        cancel = () => reject(unavailable());
      });
      pending = writeItem(lifetime, { 'text/plain': body });
      // A platform can reject the gesture before the server replies.
      pending.catch(() => {});
    },
    async commit(text: string) {
      if (!pending) return clipboardAPI(lifetime).writeText(text);
      if (!deliver) throw unavailable();
      deliver(plainText(text));
      await pending;
    },
    dispose() {
      cancel?.();
      lifetime.dispose();
    },
  };
}

/** A rich native transfer always needs both formats. Keep both promises
 * pending during authorization, including when a previous write is active. */
export function reviewedSelectionClipboard() {
  if (
    !globalThis.navigator?.clipboard?.write ||
    typeof ClipboardItem === 'undefined' ||
    ClipboardItem.supports?.('text/html') === false
  )
    throw unavailable();
  const lifetime = new Lifetime();
  type Item = { text: string; html: string; check: () => void };
  let release: ((item: Item) => void) | undefined;
  let cancel: (() => void) | undefined;
  let pending: Promise<void> | undefined;
  let guard: (() => void) | undefined;
  let previous: Promise<unknown> | undefined;
  return {
    accepted() {
      // Capture the exact queue predecessor synchronously with reservation.
      previous = unfinished?.settled;
      const transfer = new Promise<Item>((resolve, reject) => {
        release = resolve;
        cancel = () => reject(unavailable());
      });
      pending = writeItem(
        lifetime,
        {
          'text/plain': transfer.then(item => plainText(item.text)),
          'text/html': transfer.then(
            item => new Blob([item.html], { type: 'text/html' })
          ),
        },
        () => {
          lifetime.assertActive();
          guard?.();
        }
      );
      pending.catch(() => {});
    },
    async waitForTurn() {
      const queued = previous;
      if (queued) await bounded(() => abortable(lifetime.signal, queued));
    },
    async commit(item: Item) {
      if (!pending || !release) throw unavailable();
      item.check();
      guard = item.check;
      try {
        release(item);
        await bounded(() => pending);
      } catch (error) {
        const cause = platformError(error);
        if (
          cause instanceof PluginError ||
          (cause instanceof Error && cause.name === 'AbortError')
        )
          throw cause;
        throw unavailable();
      }
    },
    dispose() {
      cancel?.();
      lifetime.dispose();
    },
  };
}

export async function copyReviewedLink(
  clipboard: ReturnType<typeof reviewedClipboard>,
  url: string
) {
  try {
    await bounded(() => clipboard.commit(url));
  } catch (error) {
    throw new PluginError(
      error instanceof PluginError ? error.code : 'unavailable',
      'The link could not be copied'
    );
  }
}

export function clipboardAPI(lifetime: Lifetime) {
  // The browser only allows access during a user gesture. Call it before the
  // first await.
  const writeText = async (value: string) => {
    lifetime.assertActive();
    if (!navigator.clipboard?.writeText) {
      throw unavailable();
    }
    if (unfinished) {
      return writeItem(lifetime, { 'text/plain': plainText(value) });
    }
    await platformCall(lifetime, navigator.clipboard.writeText(value));
  };
  const readText = async () => {
    lifetime.assertActive();
    if (!navigator.clipboard?.readText) {
      throw unavailable();
    }
    return platformCall(lifetime, navigator.clipboard.readText());
  };
  return {
    writeText,
    readText,
    async write({ text, html, image }: Content) {
      lifetime.assertActive();
      if (html === undefined && !image) {
        if (text === undefined) {
          throw new PluginError('invalid', 'Expected clipboard content');
        }
        return writeText(text);
      }
      if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
        throw unavailable();
      }
      const data: Record<string, Blob | Promise<Blob>> = {};
      if (text !== undefined) {
        data['text/plain'] = plainText(text);
      }
      if (html !== undefined) {
        data['text/html'] = new Blob([html], { type: 'text/html' });
      }
      if (image) {
        data['image/png'] = toPNG(image);
      }
      await writeItem(lifetime, data);
    },
    async read() {
      lifetime.assertActive();
      const texts: string[] = [];
      const html: string[] = [];
      const images: Blob[] = [];
      if (!navigator.clipboard?.read) {
        texts.push(await readText());
      } else {
        const items = await platformCall(lifetime, navigator.clipboard.read());
        const get = (item: ClipboardItem, type: string) =>
          platformCall(lifetime, item.getType(type));
        for (const item of items) {
          if (item.types.includes('text/plain')) {
            texts.push(await (await get(item, 'text/plain')).text());
          }
          if (item.types.includes('text/html')) {
            html.push(await (await get(item, 'text/html')).text());
          }
          // An item can offer one picture in several formats.
          const image = item.types.includes('image/png')
            ? 'image/png'
            : item.types.find(type => type.startsWith('image/'));
          if (image) {
            images.push(await get(item, image));
          }
        }
        lifetime.assertActive();
      }
      return {
        text: texts.join('\n') || undefined,
        html: html.join('\n') || undefined,
        images,
      };
    },
  };
}
