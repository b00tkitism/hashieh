import type * as Y from 'yjs';

import { range } from './block-access';
import { PluginError } from './errors';
import { inlineMark, inspectInline, siteOf, targetsOf } from './inline-types';
import { richAttributes, richRuns, type RichStyle } from './rich-text';

export const unsupported = () =>
  new PluginError('unavailable', 'Unsupported clipboard selection');
export const tooLarge = () =>
  new PluginError('limit', 'Copy a smaller selection');

export type FileSource = {
  key: string;
  name: string;
  mime?: string;
  size?: number;
};

export function clipboardContent() {
  return {
    text: [] as string[],
    html: [] as string[],
    references: new Set<string>(),
    referencedBlocks: new Map<string, Set<string>>(),
    links: new Set<string>(),
    files: [] as FileSource[],
    footnotes: [] as { key: string; bind: (file: FileSource) => void }[],
    characters: 0,
    runs: 0,
  };
}
export type Content = ReturnType<typeof clipboardContent>;

export const escapeText = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

function linkDestination(content: Content, target: string) {
  const url = new URL(target);
  if (
    url.username ||
    url.password ||
    url.href.length > 4096 ||
    /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(target)
  )
    throw unsupported();
  content.links.add(url.href);
  if (content.links.size > 16) throw tooLarge();
  return url.href;
}

function marked(content: Content, text: string, style: RichStyle) {
  let html = escapeText(text).replaceAll('\n', '<br>');
  for (const [key, tag] of [
    ['bold', 'strong'],
    ['italic', 'em'],
    ['code', 'code'],
    ['strike', 's'],
    ['underline', 'u'],
  ] as const) {
    if (style[key]) html = '<' + tag + '>' + html + '</' + tag + '>';
  }
  if (style.link) {
    const href = linkDestination(content, style.link);
    html =
      '<a href="' +
      escapeText(href).replaceAll('"', '&quot;') +
      '">' +
      html +
      '</a>';
  }
  return html;
}

type Span = { offset: number; length: number };
type Delta = { insert: string; attributes?: Record<string, unknown> };

/** Serialize only the selected UTF-16 interval. Rebuild public marks from the
 * editor's typed projection so a comment ID, custom attribute, mention, or
 * cached website preview cannot hitch a ride on otherwise ordinary text. */
export function clipboardText(content: Content, text: Y.Text, span?: Span) {
  if (text.length > 65536) throw tooLarge();
  const { offset, length } = span ?? { offset: 0, length: text.length };
  range(text, offset, length);
  content.characters += length;
  if (content.characters > 131072) throw tooLarge();
  const end = offset + length;
  const source = text.toString();
  const objects = inspectInline(text).filter(
    item => item.offset >= offset && item.offset < end
  );
  let next = 0;
  let plain = '';
  let html = '';
  const delta: Delta[] = [];
  for (const run of richRuns(text)) {
    let at = Math.max(run.offset, offset);
    const stop = Math.min(end, run.offset + run.length);
    while (at < stop) {
      if (++content.runs > 4096) throw tooLarge();
      const item = objects[next];
      if (item?.offset === at) {
        const { object } = item;
        if (object.kind === 'mention' || object.kind === 'unavailable')
          throw unsupported();
        for (const id of targetsOf(object)) content.references.add(id);
        if (content.references.size > 16) throw tooLarge();
        if (object.kind === 'reference' && object.blockId) {
          const ids =
            content.referencedBlocks.get(object.pageId) ?? new Set<string>();
          ids.add(object.blockId);
          if (ids.size > 16) throw tooLarge();
          content.referencedBlocks.set(object.pageId, ids);
        }
        const site = siteOf(object);
        if (site) {
          content.characters += site.length;
          linkDestination(content, site);
        }
        const entry = { insert: ' ', attributes: inlineMark(object) };
        if (
          object.kind === 'footnote' &&
          object.reference.type === 'attachment'
        ) {
          content.footnotes.push({
            key: object.reference.blobId,
            bind(file) {
              // Use the selected attachment, not private or outdated metadata
              // that an older clipboard entry may have cached on the mark.
              entry.attributes = inlineMark(object, {
                fileName: file.name,
                ...(file.mime && { fileType: file.mime }),
              });
            },
          });
        }
        const label =
          object.kind === 'formula'
            ? object.latex
            : object.kind === 'reference'
              ? (object.title ?? object.pageId)
              : '[' + object.label + ']';
        content.characters += label.length;
        if (content.characters > 131072) throw tooLarge();
        plain += label;
        html += escapeText(label);
        delta.push(entry);
        next++;
        at++;
      } else {
        const until = Math.min(stop, item?.offset ?? stop);
        if (until <= at) throw unsupported();
        const insert = source.slice(at, until);
        const attributes = Object.keys(run.style).length
          ? richAttributes(run.style)
          : undefined;
        delta.push(attributes ? { insert, attributes } : { insert });
        content.characters += run.style.link?.length ?? 0;
        if (content.characters > 131072) throw tooLarge();
        plain += insert;
        html += marked(content, insert, run.style);
        at = until;
      }
    }
  }
  if (
    next !== objects.length ||
    delta.reduce((n, d) => n + d.insert.length, 0) !== length
  )
    throw unsupported();
  content.text.push(plain);
  content.html.push('<p>' + (html || '<br>') + '</p>');
  // The text representation used by the native BlockSuite slice transformer.
  return { '$blocksuite:internal:text$': true, delta };
}
