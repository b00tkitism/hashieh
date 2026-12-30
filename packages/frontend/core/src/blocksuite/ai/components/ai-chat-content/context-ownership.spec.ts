import { expect, test } from 'vitest';

import { ChatContextOwnership } from './context-ownership';
import type { ChatContextValue } from './type';

function setup() {
  const image = new File(['image'], 'image.png', { type: 'image/png' });
  const value: ChatContextValue = {
    quote: 'quote',
    markdown: 'markdown',
    images: [image],
    messages: [],
    status: 'idle',
    error: null,
    snapshot: null,
    attachments: [],
    combinedElementsMarkdown: null,
    docs: [],
    html: null,
    abortController: null,
  };
  return { owner: new ChatContextOwnership(), value, image };
}

test('capture consumes only its selection and is single-use', () => {
  const { owner, value } = setup();
  const captured = owner.capture(value);
  const consumed = captured.consume(value)!;
  expect(consumed.patch).toEqual({ quote: '', markdown: '', images: [] });
  expect(captured.value).toEqual(value);
  expect(captured.consume(consumed.value)).toBeUndefined();
});

const sourceContext = () => ({
  snapshot: 'selected snapshot',
  combinedElementsMarkdown: 'selected elements',
  html: '<p>selected HTML</p>',
  docs: ['selected-doc'],
  attachments: [{ sourceId: 'selected-blob', name: 'selected.pdf' }],
});

test('capture owns reference copies and consumes all acknowledged selection fields', () => {
  const { owner, value } = setup();
  const context = sourceContext();
  const current = owner.update(value, context);
  const captured = owner.capture(current);
  context.docs.push('external-mutation');
  context.attachments[0].name = 'external-name';
  expect(current).toMatchObject(sourceContext());
  expect(captured.value).toMatchObject(sourceContext());
  expect(captured.value.docs).not.toBe(current.docs);
  expect(captured.value.attachments[0]).not.toBe(current.attachments[0]);
  expect(captured.consume(current)!.value).toMatchObject({
    quote: '',
    markdown: '',
    images: [],
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
    docs: [],
    attachments: [],
  });
});

test.each([
  'snapshot',
  'combinedElementsMarkdown',
  'html',
  'docs',
  'attachments',
] as const)('acknowledgement never clears a reselected equal %s', field => {
  const { owner, value } = setup();
  const current = owner.update(value, sourceContext());
  const captured = owner.capture(current);
  const updated = owner.update(current, { [field]: current[field] });
  const consumed = captured.consume(updated)!.value;
  expect(consumed[field]).toEqual(current[field]);
  expect(consumed.quote).toBe('');
});

test.each(['quote', 'markdown'] as const)(
  'explicitly reselecting equal %s creates a new owner',
  field => {
    const { owner, value } = setup();
    const captured = owner.capture(value);
    const updated = owner.update(value, { [field]: value[field] });
    expect(captured.consume(updated)!.value[field]).toBe(value[field]);
  }
);

test('metadata updates preserve ownership and current request state', () => {
  const { owner, value } = setup();
  const captured = owner.capture(value);
  const controller = new AbortController();
  const updated = owner.update(value, {
    status: 'transmitting',
    abortController: controller,
  });
  expect(captured.isUnchanged(updated)).toBe(true);
  expect(captured.consume(updated)!.value).toMatchObject({
    status: 'transmitting',
    abortController: controller,
    quote: '',
    markdown: '',
    images: [],
  });
});

test.each([
  'quote',
  'markdown',
  'images',
  'snapshot',
  'attachments',
  'combinedElementsMarkdown',
  'docs',
  'html',
] as const)(
  'explicitly selecting the same %s invalidates pending selection preparation',
  field => {
    const { owner, value } = setup();
    const captured = owner.capture(value);
    expect(captured.isUnchanged(value)).toBe(true);
    const updated = owner.update(value, { [field]: value[field] });
    expect(captured.isUnchanged(updated)).toBe(false);
  }
);

test('selection captures follow authoritative image edits and replacement contexts', () => {
  const { owner, value, image } = setup();
  const captured = owner.capture(value);
  const updated = owner.updateImages(value, {
    type: 'append',
    images: [image],
  })!.value;
  expect(captured.isUnchanged(updated)).toBe(false);
  const appended = owner.capture(updated);
  expect(appended.isUnchanged({ ...updated })).toBe(false);
});

test('replacement images are new occurrences even when all File objects match', () => {
  const { owner, value, image } = setup();
  const captured = owner.capture(value);
  const replacement = [image, image];
  const updated = owner.update(value, { images: replacement });
  replacement.pop();
  expect(captured.consume(updated)!.value.images).toEqual([image, image]);
});

test('consecutive appends retain separate occurrences of the same File', () => {
  const { owner, value, image } = setup();
  const captured = owner.capture(value);
  const first = owner.updateImages(value, {
    type: 'append',
    images: [image],
  })!.value;
  const second = owner.updateImages(first, {
    type: 'append',
    images: [image],
  })!.value;
  expect(second.images).toEqual([image, image, image]);
  expect(captured.consume(second)!.value.images).toEqual([image, image]);
});

test('a stale rendered remove targets one occurrence, never the next identical File', () => {
  const { owner, value, image } = setup();
  const appended = owner.updateImages(value, {
    type: 'append',
    images: [image],
  })!.value;
  const removed = owner.updateImages(appended, {
    type: 'remove',
    images: value.images,
    index: 0,
  })!.value;
  expect(removed.images).toEqual([image]);
  expect(
    owner.updateImages(removed, {
      type: 'remove',
      images: value.images,
      index: 0,
    })
  ).toBeUndefined();
  const last = owner.updateImages(removed, {
    type: 'remove',
    images: appended.images,
    index: 1,
  })!.value;
  expect(last.images).toEqual([]);
});

test('cleanup preserves the identity of surviving images for old rendered callbacks', () => {
  const { owner, value, image } = setup();
  const captured = owner.capture(value);
  const appended = owner.updateImages(value, {
    type: 'append',
    images: [image],
  })!.value;
  const consumed = captured.consume(appended)!.value;
  expect(
    owner.updateImages(consumed, {
      type: 'remove',
      images: appended.images,
      index: 0,
    })
  ).toBeUndefined();
  expect(
    owner.updateImages(consumed, {
      type: 'remove',
      images: appended.images,
      index: 1,
    })!.value.images
  ).toEqual([]);
});

test.each([-1, 0.5, 1, NaN])(
  'invalid image index %s cannot remove another occurrence',
  index => {
    const { owner, value } = setup();
    expect(
      owner.updateImages(value, { type: 'remove', images: value.images, index })
    ).toBeUndefined();
  }
);

test('unrecognized displayed arrays cannot remove live images', () => {
  const { owner, value } = setup();
  expect(
    owner.updateImages(value, {
      type: 'remove',
      images: [...value.images],
      index: 0,
    })
  ).toBeUndefined();
});

test('the image limit applies to authoritative state across consecutive appends', () => {
  const { owner, value, image } = setup();
  const first = owner.updateImages(value, {
    type: 'append',
    images: Array.from({ length: 7 }, () => image),
  })!;
  expect(first.limited).toBe(false);
  const second = owner.updateImages(first.value, {
    type: 'append',
    images: [image, image],
  })!;
  expect(second.limited).toBe(true);
  expect(second.value.images).toHaveLength(9);
  const third = owner.updateImages(second.value, {
    type: 'append',
    images: [image],
  })!;
  expect(third.limited).toBe(true);
  expect(third.value.images).toHaveLength(9);
});

test.each(['reset', 'replacement'] as const)(
  '%s invalidates captures and rendered image identities',
  kind => {
    const { owner, value } = setup();
    const captured = owner.capture(value);
    const updated =
      kind === 'reset'
        ? owner.reset({ ...value, images: [...value.images] })
        : { ...value, images: [...value.images] };
    expect(captured.consume(updated)!.value).toEqual(updated);
    expect(
      owner.updateImages(updated, {
        type: 'remove',
        images: value.images,
        index: 0,
      })
    ).toBeUndefined();
  }
);

test('an acknowledgement keeps the documents and attachments that were not sent', () => {
  const { owner, value } = setup();
  const kept = { sourceId: 'kept-blob', name: 'kept.pdf' };
  const current = owner.update(value, {
    docs: ['sent', 'kept'],
    attachments: [{ sourceId: 'sent-blob', name: 'sent.pdf' }, kept],
  });
  const captured = owner.capture(current);
  const consumed = captured.consume(current, {
    docIds: ['sent'],
    blobIds: ['sent-blob'],
  })!;
  expect(consumed.value).toMatchObject({
    quote: '',
    docs: ['kept'],
    attachments: [kept],
  });
  const unsent = owner.capture(consumed.value);
  expect(
    unsent.consume(consumed.value, { docIds: [], blobIds: [] })!.patch
  ).toEqual({});
});

test('what remains after a removal still belongs to the message, a new selection does not', () => {
  const { owner, value } = setup();
  const attachment = (id: string) => ({ sourceId: id, name: `${id}.pdf` });
  const current = owner.update(value, {
    docs: ['removed', 'sent'],
    attachments: [attachment('removed-blob'), attachment('sent-blob')],
  });
  const sent = { docIds: ['sent'], blobIds: ['sent-blob'] };
  const first = owner.capture(current);
  const second = owner.capture(current);
  const rest = {
    docs: ['sent'],
    attachments: [attachment('sent-blob')],
  };
  const removed = owner.update(current, rest, 'remove');
  expect(first.isUnchanged(removed)).toBe(false);
  expect(first.consume(removed, sent)!.value).toMatchObject({
    docs: [],
    attachments: [],
  });
  const selected = owner.update(owner.reset(removed), rest);
  expect(second.consume(selected, sent)!.value).toMatchObject(rest);
});

test('a capture holds its sources until they are sent or something else is selected', () => {
  const { owner, value } = setup();
  const current = owner.update(value, {
    docs: ['one', 'two'],
    attachments: [{ sourceId: 'file', name: 'file.pdf' }],
  });
  const captured = owner.capture(current);
  const removed = owner.update(current, { docs: ['two'] }, 'remove');
  expect(captured.holds('docs')).toBe(true);
  const selected = owner.update(removed, { docs: ['two'] });
  expect(captured.holds('docs')).toBe(false);
  expect(captured.holds('attachments')).toBe(true);
  captured.consume(selected, { docIds: [], blobIds: ['file'] });
  expect(captured.holds('attachments')).toBe(false);
});
