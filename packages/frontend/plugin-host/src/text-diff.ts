import type * as Y from 'yjs';

type Run = { insert?: unknown; attributes?: Record<string, unknown> };

// These turn one character into a mention, formula or note. They belong to
// that character, and copied onto other text they would hide it.
const objects = new Set(['reference', 'mention', 'latex', 'footnote']);

export function hasInlineObject(
  attributes: Record<string, unknown> | undefined
) {
  return (
    !!attributes &&
    Object.keys(attributes).some(
      key => objects.has(key) && attributes[key] != null
    )
  );
}

/** The style of one character, or none outside the text. */
export function formatAt(text: Y.Text, index: number) {
  let offset = 0;
  for (const { insert, attributes } of text.toDelta() as Run[]) {
    offset += typeof insert === 'string' ? insert.length : 1;
    if (index >= 0 && index < offset) {
      return Object.fromEntries(
        Object.entries(attributes ?? {}).filter(([key]) => !objects.has(key))
      );
    }
  }
  return {};
}

// Turn a shared text into another value by replacing only the part that
// differs, in the format of the text it replaces. What someone else types
// outside that part survives. Surrogate pairs stay whole.
export function updateText(text: Y.Text, value: string) {
  const before = text.toString();
  if (before === value) {
    return;
  }
  let start = 0;
  let end = 0;
  // Embedded objects take up a position that the plain text does not show.
  if (before.length === text.length) {
    const shorter = Math.min(before.length, value.length);
    while (start < shorter && before[start] === value[start]) {
      start++;
    }
    if (/[\uD800-\uDBFF]/.test(before[start - 1] ?? '')) {
      start--;
    }
    while (
      end < shorter - start &&
      before[before.length - 1 - end] === value[value.length - 1 - end]
    ) {
      end++;
    }
    if (/[\uDC00-\uDFFF]/.test(before[before.length - end] ?? '')) {
      end--;
    }
  }
  const removed = text.length - start - end;
  const added = value.slice(start, value.length - end);
  if (added) {
    text.insert(start, added, formatAt(text, removed ? start : start - 1));
  }
  if (removed) {
    text.delete(start + added.length, removed);
  }
}
