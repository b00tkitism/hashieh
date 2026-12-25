import { I18n } from '@affine/i18n';

import type { AICanvasPreview } from './ai-canvas';
import type { AIChange, AIDocumentPreview } from './ai-document';
import { same } from './canvas-model';

/**
 * Shows proposed changes in words, for people who do not know what a block or
 * an ID is. `exactChanges` has every value, for whoever wants to see those.
 */
const verbs: Record<string, 'add' | 'change' | 'move' | 'remove'> = {
  'block.insert': 'add',
  'canvas.frame': 'add',
  'block.update': 'change',
  'canvas.update': 'change',
  'doc.meta': 'change',
  'block.move': 'move',
  'block.delete': 'remove',
  'canvas.remove': 'remove',
};

/**
 * Signs that nobody sees can make a change look like another. Only the forms
 * of letters and pictures, for example in Persian words and families, stay.
 */
const hidden =
  /(?![\uFE00-\uFE0F])[\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]/gu;
const joiner = /^[\u200C\u200D]$/;
const joinedBefore =
  /(?:(?!\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic})\p{L}\p{M}*|\p{Extended_Pictographic}[\uFE0F\p{Emoji_Modifier}]*)$/u;
const joinedAfter =
  /^(?:(?!\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic})\p{L}|\p{Extended_Pictographic})/u;

export const visible = (text: string) =>
  text.replace(hidden, (sign, index: number) =>
    joiner.test(sign) &&
    joinedBefore.test(text.slice(Math.max(0, index - 8), index)) &&
    joinedAfter.test(text.slice(index + 1, index + 3))
      ? sign
      : `[U+${(sign.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`
  );

export function element<K extends keyof HTMLElementTagNameMap>(
  name: K,
  text?: string
) {
  const result = document.createElement(name);
  if (text !== undefined) {
    result.textContent = visible(text);
    result.dir = 'auto';
  }
  return result;
}

type Fields = Record<string, unknown>;
const isRecord = (value: unknown): value is Fields =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const known = {
  text: 'com.affine.plugins.ai.field.text',
  title: 'com.affine.plugins.ai.field.title',
  bounds: 'com.affine.plugins.ai.field.bounds',
  style: 'com.affine.plugins.ai.field.style',
  checked: 'com.affine.plugins.ai.field.checked',
  favorite: 'com.affine.plugins.ai.field.favorite',
  tags: 'com.affine.plugins.ai.field.tags',
  url: 'com.affine.plugins.ai.field.url',
} as const;

/** "lineWidth" as "Line width". Names of the user's own fields stay. */
function fieldName(key: string) {
  if (Object.hasOwn(known, key)) {
    return I18n[known[key as keyof typeof known]]();
  }
  const words = key.replace(/([a-z])([A-Z])/g, '$1 $2');
  return words === key && /[^a-z]/.test(key)
    ? key
    : words[0]?.toUpperCase() + words.slice(1).toLowerCase();
}

/** A value as people write it, or undefined if only code can show it. */
function plain(value: unknown): string | undefined {
  if (value === null || value === undefined || value === '') {
    return I18n['com.affine.plugins.ai.empty']();
  }
  switch (typeof value) {
    case 'boolean':
      return value
        ? I18n['com.affine.plugins.ai.yes']()
        : I18n['com.affine.plugins.ai.no']();
    case 'string':
    case 'number':
      return String(value);
  }
  if (Array.isArray(value)) {
    const items = value.map(item => (isRecord(item) ? undefined : plain(item)));
    return items.includes(undefined)
      ? undefined
      : items.join(', ') || I18n['com.affine.plugins.ai.empty']();
  }
  return undefined;
}

function paragraph(text: string) {
  const result = element('p', text);
  result.className = 'ext-ai-text';
  return result;
}

/** Marks what differs, without splitting a character. */
function marked(tag: 'del' | 'ins', own: string, other: string) {
  const [from, to] = [Array.from(visible(own)), Array.from(visible(other))];
  const shorter = Math.min(from.length, to.length);
  let start = 0;
  while (start < shorter && from[start] === to[start]) {
    start++;
  }
  let end = 0;
  while (end < shorter - start && from.at(-1 - end) === to.at(-1 - end)) {
    end++;
  }
  const result = paragraph('');
  const middle = from.slice(start, from.length - end).join('');
  result.append(from.slice(0, start).join(''));
  if (middle) {
    const mark = document.createElement(tag);
    mark.textContent = middle;
    result.append(mark);
  }
  result.append(from.slice(from.length - end).join(''));
  return result;
}

function beforeAndAfter(before: string, after: string) {
  const list = element('dl');
  for (const [name, content] of [
    [
      I18n['com.affine.plugins.ai.before'](),
      before
        ? marked('del', before, after)
        : paragraph(I18n['com.affine.plugins.ai.empty']()),
    ],
    [
      I18n['com.affine.plugins.ai.after'](),
      after
        ? marked('ins', after, before)
        : paragraph(I18n['com.affine.plugins.ai.empty']()),
    ],
  ] as const) {
    const value = element('dd');
    value.append(content);
    list.append(element('dt', name), value);
  }
  return list;
}

/** The parts of a view, and whether it leaves out something. */
type View = { content: Node[]; hasMore?: boolean };

/** What differs between two versions of a block or an element. */
function differences(before: unknown, after: unknown): View {
  if (!isRecord(before) || !isRecord(after)) {
    const [from, to] = [plain(before), plain(after)];
    return from === undefined || to === undefined
      ? { content: [], hasMore: true }
      : {
          content: [
            beforeAndAfter(before === '' ? '' : from, after === '' ? '' : to),
          ],
        };
  }
  const content: Node[] = [];
  let hasMore = false;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (same(before[key], after[key])) {
      continue;
    }
    const field = element('div');
    field.append(element('strong', fieldName(key)));
    const [from, to] = [plain(before[key]), plain(after[key])];
    if (key === 'bounds' || from === undefined || to === undefined) {
      hasMore = true;
    } else {
      field.append(beforeAndAfter(from, to));
    }
    content.push(field);
  }
  return { content, hasMore };
}

/** What people read in a block that has no text of its own. */
const readable = ['title', 'caption', 'name', 'url', 'latex', 'html'];

/** Blocks or elements that come or go, with everything they say. */
function outline(value: unknown, isNew: boolean): View {
  let hasMore = false;
  const list = (items: unknown[]) => {
    const result = element('ul');
    for (const item of items) {
      if (!isRecord(item)) {
        hasMore = true;
        continue;
      }
      const props = isRecord(item.props) ? item.props : {};
      const { children } = item;
      const texts = [
        item.text,
        ...readable.flatMap(key => [item[key], props[key]]),
      ].filter(text => typeof text === 'string' && text.trim());
      const kind = item.flavour ?? item.kind;
      const entry = element('li');
      entry.append(
        paragraph(
          texts.join('\n') ||
            fieldName(
              typeof kind === 'string'
                ? (kind.split(':').at(-1) as string).replaceAll('-', ' ')
                : ''
            )
        )
      );
      const others = Object.entries(props).filter(
        ([key, value]) =>
          key !== 'text' &&
          !(typeof value === 'string' && texts.includes(value))
      );
      if (isNew) {
        for (const [key, value] of others) {
          const words = plain(value);
          hasMore ||= words === undefined;
          if (words !== undefined) {
            const note = element('small', `${fieldName(key)}: ${words}`);
            entry.append(note);
          }
        }
      } else {
        hasMore ||= others.length > 0;
      }
      // An element of the canvas has the IDs of what is in it.
      if (Array.isArray(children) && children.some(isRecord)) {
        entry.append(list(children));
      }
      result.append(entry);
    }
    return result;
  };
  const content = [list(Array.isArray(value) ? value : [value])];
  return { content, hasMore };
}

function placeOf({ place }: AIChange) {
  return place?.text
    ? I18n[`com.affine.plugins.ai.place.${place.at}`]({ text: place.text })
    : I18n['com.affine.plugins.ai.place.other']();
}

function viewOf(change: AIChange): View {
  const { type, before, after } = change;
  switch (type) {
    case 'block.insert': {
      const { content, hasMore } = outline(after, true);
      return {
        content: change.place
          ? [paragraph(placeOf(change)), ...content]
          : content,
        hasMore,
      };
    }
    case 'block.move':
      return { content: [paragraph(placeOf(change))] };
    case 'canvas.frame':
      return outline(after, true);
    case 'block.delete':
    case 'canvas.remove':
      return outline(before, false);
    default:
      return differences(before, after);
  }
}

function changeView(change: AIChange) {
  const { type, target, label, before } = change;
  const field = element('fieldset');
  const verb =
    I18n[
      `com.affine.plugins.ai.${(type && verbs[type]) ?? (before === null ? 'add' : 'change')}`
    ]();
  // The name of a field is for people, and any other target is an ID.
  const name = type === 'doc.meta' ? fieldName(target) : label;
  const hasName =
    !!name && !['block.insert', 'block.delete'].includes(type ?? '');
  field.append(element('legend', hasName ? `${verb}: ${name}` : verb));
  const { content, hasMore } = viewOf(change);
  field.append(...content);
  if (hasMore) {
    field.append(element('small', I18n['com.affine.plugins.ai.more']()));
  }
  return field;
}

/** The picture shows new shapes and arrows. This says the same in words. */
function drawingView({ shapes, connectors }: AICanvasPreview) {
  const field = element('fieldset');
  field.append(element('legend', I18n['com.affine.plugins.ai.add']()));
  const list = element('ul');
  const nameOf = (id: string) =>
    shapes.find(shape => shape.id === id)?.text.trim() ||
    I18n['com.affine.plugins.ai.shape']();
  for (const { id, existing } of shapes) {
    if (!existing) {
      list.append(element('li', nameOf(id)));
    }
  }
  for (const { source, target } of connectors) {
    list.append(
      element(
        'li',
        I18n['com.affine.plugins.ai.arrow']({
          from: nameOf(source),
          to: nameOf(target),
        })
      )
    );
  }
  field.append(list);
  return field;
}

export function changesView({ changes, diagram }: AIDocumentPreview) {
  const drawn = new Set(
    [...(diagram?.shapes ?? []), ...(diagram?.connectors ?? [])].map(
      ({ id }) => id
    )
  );
  return [
    ...(diagram ? [drawingView(diagram)] : []),
    ...changes
      .filter(({ type, target }) => type || !drawn.has(target))
      .map(changeView),
  ];
}

function code(value: unknown) {
  return element(
    'pre',
    typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  );
}

/** Every value exactly as it is checked and written. */
export function exactChanges({ document, changes }: AIDocumentPreview) {
  return [
    element('h4', `${document.title} (${document.id})`),
    ...changes.flatMap(({ type, target, before, after }) => [
      element('h5', type ? `${type}: ${target}` : target),
      element('small', I18n['com.affine.plugins.ai.before']()),
      code(before),
      element('small', I18n['com.affine.plugins.ai.after']()),
      code(after),
    ]),
  ];
}
