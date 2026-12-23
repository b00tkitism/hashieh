import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { platformCall } from './platform-call';

type Content = { text?: string; html?: string; image?: Blob };

const unavailable = () =>
  new PluginError('unavailable', 'Clipboard unavailable');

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
  return { source: img, width: img.naturalWidth, height: img.naturalHeight };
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
    canvas.getContext('2d')?.drawImage(source, 0, 0);
    const png = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(resolve, 'image/png')
    );
    if (!png) {
      throw new Error('The picture is empty or too large');
    }
    return png;
  } catch (error) {
    throw new PluginError('invalid', 'Expected a picture', { cause: error });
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
        data['text/plain'] = new Blob([text], { type: 'text/plain' });
      }
      if (html !== undefined) {
        data['text/html'] = new Blob([html], { type: 'text/html' });
      }
      if (image) {
        data['image/png'] = toPNG(image);
      }
      // Browsers hide why a picture failed, so also wait for it directly.
      const written = navigator.clipboard.write([new ClipboardItem(data)]);
      await platformCall(
        lifetime,
        Promise.all([data['image/png'], written]).then(() => undefined)
      );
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
