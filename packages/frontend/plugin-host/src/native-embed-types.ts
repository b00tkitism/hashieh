import { z } from 'zod';

import { PluginError } from './errors';
import { validId } from './reviewed-note';

// The native HTML renderer has its own scripting context. Only an inert,
// balanced formatting fragment without attributes may enter this contract.
const markup =
  /^(?:p|br|hr|strong|em|b|i|u|s|sub|sup|h[1-6]|pre|code|blockquote|ul|ol|li|table|tbody|thead|tr|th|td)$/;
function inert(text: string) {
  const stack: string[] = [];
  let start = 0;
  while ((start = text.indexOf('<', start)) !== -1) {
    const end = text.indexOf('>', start);
    if (end < 0 || end - start > 12) return false;
    const token = text.slice(start + 1, end);
    const close = token.startsWith('/');
    const name = close ? token.slice(1) : token;
    if (!markup.test(name)) return false;
    if (close) {
      if (stack.pop() !== name) return false;
    } else if (name !== 'br' && name !== 'hr') {
      if (stack.length >= 32) return false;
      stack.push(name);
    }
    start = end + 1;
  }
  return stack.length === 0;
}
const text = (size: number) =>
  z
    .string()
    .max(size)
    .refine(
      value =>
        !/[\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value) &&
        !/\p{Cc}/u.test(value.replace(/[\n\t]/g, ''))
    );
const caption = text(500).nullable().optional();
const address = (pattern: RegExp) => z.string().max(512).regex(pattern);
const github =
  /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99})\/(issues|pull)\/([1-9]\d{0,14})$/;
const youtube =
  /^https:\/\/(?:www\.youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{11})$/;
const loom = /^https:\/\/www\.loom\.com\/share\/([0-9a-f]{32})$/;
const figma =
  /^https:\/\/www\.figma\.com\/(?:file|design|proto|board)\/[a-zA-Z0-9]{22,128}(?:\/[\w-]{1,128})?$/;
// These forms go through the native provider's validation and preview.
// Never accept an iframe source, generated HTML, credentials or arbitrary hosts.
const iframe = [
  /^https:\/\/docs\.google\.com\/document\/d\/[\w-]{1,180}\/edit\?usp=sharing$/,
  /^https:\/\/drive\.google\.com\/(?:file\/d\/[\w-]{1,180}\/view|drive\/folders\/[\w-]{1,180})\?usp=sharing$/,
  /^https:\/\/miro\.com\/app\/board\/[\w=-]{1,128}\/?$/,
  /^https:\/\/www\.bilibili\.com\/video\/(?:BV[0-9a-zA-Z]{10}|av\d{1,15})\/?$/,
  /^https:\/\/open\.spotify\.com\/(?:episode|show|album|track|playlist|artist)\/[a-zA-Z0-9]{22}$/,
];
export const key = z.string().refine(validId);
function preview<F extends string, T extends z.ZodRawShape>(
  flavour: F,
  fields: T
) {
  return z
    .object({
      flavour: z.literal(flavour),
      props: z.object({ ...fields, caption }).strict(),
    })
    .strict();
}
export const nativeEmbed = z.discriminatedUnion('flavour', [
  preview('affine:embed-synced-doc', { pageId: key }),
  preview('affine:embed-github', {
    url: address(github),
    style: z.enum(['vertical', 'horizontal', 'list', 'cube']).optional(),
  }),
  preview('affine:embed-youtube', { url: address(youtube) }),
  preview('affine:embed-loom', { url: address(loom) }),
  preview('affine:embed-figma', { url: address(figma) }),
  preview('affine:embed-iframe', {
    url: z
      .string()
      .max(512)
      .refine(value => iframe.some(p => p.test(value))),
  }),
  preview('affine:embed-html', {
    html: text(4096).refine(value => !!value.trim() && inert(value)),
  }),
]);
export type NativeEmbed = z.infer<typeof nativeEmbed>;
const bookmarkAddress = z
  .string()
  .max(2048)
  .refine(raw => {
    if (!/^https:\/\/[^\s@/?#\\]+(?:[/?#][^\s\\]*)?$/u.test(raw)) return false;
    try {
      const url = new URL(raw);
      return (
        !url.username &&
        !url.password &&
        !url.port &&
        url.hostname.includes('.') &&
        !/^[\d.]+$|^\[|\.(localhost|local|internal)\.?$/.test(url.hostname) &&
        (url.href === raw || url.href === raw + '/')
      );
    } catch {
      return false;
    }
  });
export const canvasEmbed = z.discriminatedUnion('flavour', [
  ...nativeEmbed.options,
  preview('affine:embed-linked-doc', {
    pageId: key,
    style: z
      .enum(['vertical', 'horizontal', 'list', 'cube', 'horizontalThin'])
      .optional(),
  }),
  preview('affine:bookmark', {
    url: bookmarkAddress,
    style: z.enum(['vertical', 'horizontal', 'list', 'cube']).optional(),
  }),
]);
export type CanvasEmbed = z.infer<typeof canvasEmbed>;
export type EmbedPreview = {
  kind: string;
  target?: { name: string; id: string };
  url?: string;
  html?: string;
  caption?: string | null;
  style?: string;
};
export function visibleEmbed(
  flavour: string,
  props: Record<string, unknown>,
  board = false
): CanvasEmbed {
  // A scoped embed cannot be retargeted as if it represented the whole note.
  // The card review cannot represent document title or description aliases.
  if (
    (['affine:embed-synced-doc', 'affine:embed-linked-doc'].includes(flavour) &&
      (props.params != null ||
        (board && (props.title != null || props.description != null)))) ||
    (board && props.footnoteIdentifier != null) ||
    (flavour === 'affine:embed-html' && props.design != null)
  )
    throw unsupported();
  const allowed = board ? canvasEmbed : nativeEmbed;
  const schema = allowed.options.find(
    item => item.shape.flavour.value === flavour
  );
  if (!schema) throw unsupported();
  const values = Object.fromEntries(
    Object.keys(schema.shape.props.shape)
      .filter(field => props[field] !== undefined)
      .map(field => [field, props[field]])
  );
  const result = allowed.safeParse({ flavour, props: values });
  if (!result.success) throw unsupported();
  return result.data;
}
function unsupported() {
  return new PluginError('unavailable', 'This embed cannot be edited here');
}
export function embedProps(
  block: CanvasEmbed,
  previous?: CanvasEmbed
): Record<string, unknown> {
  const { props } = block;
  const before = previous?.props;
  if (
    !('url' in props) ||
    (before && 'url' in before && before.url === props.url)
  )
    return { ...props };
  const source = (pattern: RegExp) => {
    const parts = pattern.exec(props.url);
    if (!parts) throw unsupported();
    return parts;
  };
  const empty = { title: null, description: null };
  switch (block.flavour) {
    case 'affine:bookmark':
      return { ...props, ...empty, icon: null, image: null };
    case 'affine:embed-github': {
      const [, owner, repo, kind, githubId] = source(github);
      return {
        ...props,
        ...empty,
        owner,
        repo,
        githubId,
        githubType: kind === 'issues' ? 'issue' : 'pr',
        image: null,
        status: null,
        statusReason: null,
        createdAt: null,
        assignees: null,
      };
    }
    case 'affine:embed-loom':
      return {
        ...props,
        ...empty,
        image: null,
        videoId: source(loom)[1],
      };
    case 'affine:embed-youtube':
      return {
        ...props,
        ...empty,
        image: null,
        creator: null,
        creatorUrl: null,
        creatorImage: null,
        videoId: source(youtube)[1],
      };
    case 'affine:embed-iframe':
      return { ...props, ...empty, iframeUrl: '' };
    default:
      return { ...props, ...empty };
  }
}
