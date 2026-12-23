/**
 * @vitest-environment happy-dom
 */
import { expect, test, vi } from 'vitest';

import { withDraftAbort } from './ai-draft-async';
import {
  DRAFT_RECOVERY_LIMITS,
  exportDraftRecovery,
  parseDraftRecovery,
} from './ai-draft-recovery';

const active = () => new AbortController().signal;
const state = () => ({
  input: '  پرسش\nnext  \n',
  quote: '<img src=x onerror=alert(1)>',
  markdown: '**quoted**',
  images: [
    new File(['first'], 'same.png', { type: 'image/png' }),
    new File(['other'], 'same.png', { type: 'image/png' }),
  ],
});
const envelope = async () =>
  JSON.parse(await (await exportDraftRecovery(state(), [], active())).text());
const blob = (value: unknown) =>
  new Blob([JSON.stringify(value)], { type: 'application/json' });

const selectedContext = () => ({
  snapshot: '{"blocks":["selected"]}',
  combinedElementsMarkdown: '  selected elements\n',
  html: '<img src="https://private.invalid/image" onerror="alert(1)">',
  docs: ['document-a', 'document-b'],
  attachments: [{ sourceId: 'attachment-a', name: 'selected.pdf' }],
});

test('portable recovery preserves every selected context field without resolving references', async () => {
  const context = selectedContext();
  const exported = await exportDraftRecovery(
    { ...state(), ...context },
    [],
    active()
  );
  expect(JSON.parse(await exported.text()).version).toBe(2);
  expect(await parseDraftRecovery(exported, active())).toMatchObject(context);
});

test('context is captured before exporting image bytes', async () => {
  const original = { ...state(), ...selectedContext() };
  const reading = Promise.withResolvers<ArrayBuffer>();
  vi.spyOn(original.images[0], 'arrayBuffer').mockReturnValue(reading.promise);
  const exporting = exportDraftRecovery(original, [], active());
  original.docs[0] = 'changed-document';
  original.attachments[0].name = 'changed-name';
  original.html = 'changed-html';
  reading.resolve(new TextEncoder().encode('first').buffer);
  expect(await parseDraftRecovery(await exporting, active())).toMatchObject(
    selectedContext()
  );
});

test.each([
  ['snapshot', 1],
  ['html', {}],
  ['combinedElementsMarkdown', []],
  ['docs', [null]],
  ['docs', ['']],
  ['docs', ['document'.repeat(1024)]],
  ['docs', Array.from({ length: 257 }, () => 'document')],
  ['attachments', [{ sourceId: '', name: 'file' }]],
  ['attachments', [{ sourceId: 'source', name: 1 }]],
  ['attachments', [{ sourceId: 'source', name: 'x'.repeat(1025) }]],
  [
    'attachments',
    Array.from({ length: 257 }, () => ({ sourceId: 'source', name: 'file' })),
  ],
] as const)(
  'rejects malformed or oversized context %s',
  async (field, invalid) => {
    const value = await envelope();
    value.draft[field] = invalid;
    await expect(parseDraftRecovery(blob(value), active())).rejects.toThrow();
  }
);

test('context text shares the total recovery text limit', async () => {
  const value = await envelope();
  value.draft.snapshot = 'x'.repeat(DRAFT_RECOVERY_LIMITS.textCharacters);
  await expect(parseDraftRecovery(blob(value), active())).rejects.toThrow();
});

test('legacy recovery remains readable without inventing selected references', async () => {
  const value = await envelope();
  value.version = 1;
  const restored = await parseDraftRecovery(blob(value), active());
  expect(restored.input).toBe(state().input);
  expect(restored.docs).toBeUndefined();
});

test.each(['docs', 'attachments'] as const)(
  'rejects sparse %s before export',
  async field => {
    const sparse: unknown[] = [];
    sparse.length = 1;
    await expect(
      exportDraftRecovery({ ...state(), [field]: sparse }, [], active())
    ).rejects.toThrow();
  }
);

test('empty context values remain explicit through recovery', async () => {
  const context = {
    snapshot: null,
    combinedElementsMarkdown: '',
    html: null,
    docs: [],
    attachments: [],
  };
  expect(
    await parseDraftRecovery(
      await exportDraftRecovery({ ...state(), ...context }, [], active()),
      active()
    )
  ).toMatchObject(context);
});

test('portable recovery preserves exact text, duplicate names and separate image bytes', async () => {
  const original = state();
  const exported = await exportDraftRecovery(
    original,
    [
      {
        name: 'missing.png',
        size: 12,
        type: 'image/png',
        cacheKey: 'private-owner-key',
      },
    ],
    active()
  );
  expect(await exported.text()).not.toContain('private-owner-key');
  const recovered = await parseDraftRecovery(exported, active());
  expect(recovered).toMatchObject({
    input: original.input,
    quote: original.quote,
    markdown: original.markdown,
  });
  expect(await Promise.all(recovered.images.map(file => file.text()))).toEqual([
    'first',
    'other',
  ]);
  expect(recovered.images.map(file => file.name)).toEqual([
    'same.png',
    'same.png',
  ]);
  expect(recovered.missingImages).toMatchObject([
    { name: 'missing.png', size: 12 },
  ]);
});

test.each([
  'format',
  'version',
  'owner',
  'text',
  'count',
  'metadata',
  'missing',
  'size',
  'mime',
  'encoding',
  'canonical',
] as const)(
  'rejects invalid %s without partially returning a draft',
  async corruption => {
    const value = await envelope();
    if (corruption === 'format') value.format = 'other-format';
    else if (corruption === 'version') value.version = 4;
    else if (corruption === 'owner')
      value.owner = { accountId: 'untrusted-owner' };
    else if (corruption === 'text') value.draft.input = 123;
    else if (corruption === 'count') value.attachments.pop();
    else if (corruption === 'metadata')
      value.attachments[0].name = 'different.png';
    else if (corruption === 'missing') value.attachments[0].missing = true;
    else if (corruption === 'size')
      value.draft.images[0].size = value.attachments[0].size = -1;
    else if (corruption === 'mime')
      value.draft.images[0].type = value.attachments[0].type = 'text/html';
    else if (corruption === 'encoding') value.attachments[0].data = '!!!!';
    else {
      value.draft.images[0].size = value.attachments[0].size = 1;
      value.attachments[0].data = 'AR==';
    }
    await expect(parseDraftRecovery(blob(value), active())).rejects.toThrow(
      'AI draft recovery file is invalid'
    );
  }
);

test('rejects an oversized file before reading any bytes', async () => {
  const read = vi.fn();
  const file = {
    size: DRAFT_RECOVERY_LIMITS.fileBytes + 1,
    arrayBuffer: read,
  } as unknown as Blob;
  await expect(parseDraftRecovery(file, active())).rejects.toThrow(
    'supported limits'
  );
  expect(read).not.toHaveBeenCalled();
});

test.each(['images', 'text', 'image-size'] as const)(
  'enforces the %s limit on recovery metadata',
  async kind => {
    const value = await envelope();
    if (kind === 'images') {
      value.draft.images = Array.from(
        { length: DRAFT_RECOVERY_LIMITS.images + 1 },
        () => value.draft.images[0]
      );
      value.attachments = Array.from(
        { length: DRAFT_RECOVERY_LIMITS.images + 1 },
        () => value.attachments[0]
      );
    } else if (kind === 'text')
      value.draft.input = 'x'.repeat(DRAFT_RECOVERY_LIMITS.textCharacters + 1);
    else
      value.draft.images[0].size = value.attachments[0].size =
        DRAFT_RECOVERY_LIMITS.imageBytes + 1;
    await expect(parseDraftRecovery(blob(value), active())).rejects.toThrow(
      'supported limits'
    );
  }
);

test('rejects invalid UTF-8 rather than silently replacing source text', async () => {
  const text = JSON.stringify(await envelope());
  const bytes = new TextEncoder().encode(text);
  bytes[bytes.indexOf('f'.charCodeAt(0))] = 255;
  await expect(parseDraftRecovery(new Blob([bytes]), active())).rejects.toThrow(
    'invalid'
  );
});

test('legacy duplicate cache keys do not conflate distinct embedded attachment data', async () => {
  const value = await envelope();
  value.draft.images[1].cacheKey = value.draft.images[0].cacheKey;
  value.attachments[1].cacheKey = value.attachments[0].cacheKey;
  const recovered = await parseDraftRecovery(blob(value), active());
  expect(await Promise.all(recovered.images.map(file => file.text()))).toEqual([
    'first',
    'other',
  ]);
});

test('exports a call-time snapshot even if the caller changes its arrays and fields', async () => {
  const original = state();
  const exporting = exportDraftRecovery(original, [], active());
  original.input = 'later text';
  original.images.length = 0;
  const recovered = await parseDraftRecovery(await exporting, active());
  expect(recovered.input).toBe('  پرسش\nnext  \n');
  expect(recovered.images).toHaveLength(2);
});

test.each(['unreadable', 'wrong-size'] as const)(
  '%s attachment does not prevent backing up text and other images',
  async failure => {
    const original = state();
    vi.spyOn(original.images[0], 'arrayBuffer').mockImplementation(() =>
      failure === 'unreadable'
        ? Promise.reject(new Error('Private attachment read failure'))
        : Promise.resolve(new ArrayBuffer(0))
    );
    const exported = await exportDraftRecovery(original, [], active());
    expect(await exported.text()).not.toContain('Private attachment');
    const recovered = await parseDraftRecovery(exported, active());
    expect(recovered.input).toBe(original.input);
    expect(recovered.quote).toBe(original.quote);
    expect(recovered.markdown).toBe(original.markdown);
    expect(
      await Promise.all(recovered.images.map(file => file.text()))
    ).toEqual(['other']);
    expect(recovered.missingImages).toMatchObject([
      { name: 'same.png', type: 'image/png', size: 5 },
    ]);
  }
);

test('cancellation settles a blocked import and consumes a later read failure', async () => {
  const controller = new AbortController();
  const pending = Promise.withResolvers<ArrayBuffer>();
  const file = { size: 1, arrayBuffer: () => pending.promise } as Blob;
  const parsing = parseDraftRecovery(file, controller.signal);
  controller.abort();
  await expect(parsing).rejects.toMatchObject({ name: 'AbortError' });
  pending.reject(new Error('Late private read failure'));
  await Promise.resolve();
});

test.each(['resolve', 'reject', 'abort'] as const)(
  '%s releases the abort listener',
  async outcome => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const pending = Promise.withResolvers<string>();
    const waiting = withDraftAbort(pending.promise, controller.signal);
    if (outcome === 'resolve') pending.resolve('done');
    else if (outcome === 'reject') pending.reject(new Error('Failed'));
    else controller.abort();
    if (outcome === 'resolve') await expect(waiting).resolves.toBe('done');
    else await expect(waiting).rejects.toBeDefined();
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    pending.resolve('late');
  }
);

const fileSource = (text = 'source bytes') => {
  const file = new File([text], 'source.pdf', { type: 'application/pdf' });
  return {
    kind: 'file' as const,
    id: 'saved-id',
    name: file.name,
    size: file.size,
    type: file.type,
    file,
  };
};
const librarySources = () => [
  { kind: 'doc' as const, id: 'doc-a', name: 'Plan' },
  { kind: 'tag' as const, id: 'tag-a', name: 'Urgent' },
  { kind: 'collection' as const, id: 'collection-a', name: 'Work' },
];
const sourceEnvelope = async () =>
  JSON.parse(
    await (
      await exportDraftRecovery(
        { ...state(), sources: [...librarySources(), fileSource()] },
        [],
        active()
      )
    ).text()
  );

test('portable recovery keeps every selected source, its identity and exact file bytes', async () => {
  const value = await sourceEnvelope();
  expect(value.version).toBe(3);
  expect(JSON.stringify(value)).not.toContain('saved-id');
  const { sources, images } = await parseDraftRecovery(blob(value), active());
  expect(sources!.slice(0, 3)).toEqual(librarySources());
  const file = sources![3] as ReturnType<typeof fileSource>;
  expect(file).toMatchObject({ kind: 'file', name: 'source.pdf', size: 12 });
  expect(file.id).not.toBe('saved-id');
  expect(await file.file.text()).toBe('source bytes');
  expect(images).toHaveLength(2);
});

test('missing and unreadable source files are exported as missing', async () => {
  const { file: _file, ...missing } = fileSource();
  const unreadable = { ...fileSource('unreadable'), id: 'other-id' };
  vi.spyOn(unreadable.file, 'arrayBuffer').mockRejectedValue(
    new Error('unreadable')
  );
  const exported = await exportDraftRecovery(
    { ...state(), sources: [missing, unreadable] },
    [],
    active()
  );
  const { sources } = await parseDraftRecovery(exported, active());
  expect(sources).toHaveLength(2);
  for (const source of sources!) expect(source).not.toHaveProperty('file');
});

test('images and source files share the recovery byte limit', async () => {
  const half = DRAFT_RECOVERY_LIMITS.imageBytes / 2;
  const oversized = fileSource();
  const large = new File([new Uint8Array(half + 1)], 'large.pdf');
  Object.assign(oversized, { file: large, size: large.size });
  await expect(
    exportDraftRecovery(
      {
        ...state(),
        images: [new File([new Uint8Array(half)], 'large.png')],
        sources: [oversized],
      },
      [],
      active()
    )
  ).rejects.toThrow('exceeds supported limits');
});

test.each([
  ['not a list', { sources: {} }],
  ['absent', { sources: undefined }],
  ['unknown kind', { kind: 'favorite' }],
  ['bytes of another size', { size: 1 }],
  ['invalid bytes', { data: '!!!!' }],
  ['bytes marked missing', { missing: true }],
  ['absent bytes marked available', { data: null }],
  ['oversized', { size: 50 * 1024 * 1024 + 1 }],
  ['invalid type', { type: 1 }],
])('rejects sources with %s', async (_name, change) => {
  const value = await sourceEnvelope();
  if ('sources' in change) value.sources = change.sources;
  else Object.assign(value.sources[3], change);
  await expect(parseDraftRecovery(blob(value), active())).rejects.toThrow();
});

test('an older recovery file still loads and cannot smuggle in sources', async () => {
  const value = await envelope();
  expect(value.version).toBe(2);
  for (const version of [1, 2]) {
    const recovered = await parseDraftRecovery(
      blob({ ...value, version, sources: librarySources() }),
      active()
    );
    expect(recovered.sources).toBeUndefined();
    expect(recovered.input).toBe(state().input);
  }
});

test('images that do not fit are named and left out, and everything else is exported', async () => {
  const image = (name: string, size: number) =>
    new File([new Uint8Array(size)], name, { type: 'image/png' });
  // Images that are left out are never read, so only they are large here:
  // encoding many MiB can take longer than a test may on a busy machine.
  const { imageBytes } = DRAFT_RECOVERY_LIMITS;
  const original = {
    ...state(),
    images: [
      image('huge.png', imageBytes + 1),
      image('one.png', 1024),
      image('two.png', 1024),
      // It would fit without the two images before it.
      image('three.png', imageBytes - 1024),
      image('small.png', 8),
    ],
    sources: [...librarySources(), fileSource()],
  };
  // Without a way to tell the user, nothing may be left out.
  await expect(exportDraftRecovery(original, [], active())).rejects.toThrow(
    'exceeds supported limits'
  );
  const onOmitted = vi.fn();
  const exported = await exportDraftRecovery(original, [], active(), onOmitted);
  expect(onOmitted).toHaveBeenCalledExactlyOnceWith(['huge.png', 'three.png']);
  const recovered = await parseDraftRecovery(exported, active());
  expect(recovered.input).toBe(original.input);
  expect(recovered.images.map(({ name }) => name)).toEqual([
    'one.png',
    'two.png',
    'small.png',
  ]);
  expect(recovered.missingImages.map(({ name, size }) => [name, size])).toEqual(
    [
      ['huge.png', imageBytes + 1],
      ['three.png', imageBytes - 1024],
    ]
  );
  expect(recovered.sources).toHaveLength(librarySources().length + 1);
  // The recovered draft can be exported again.
  await expect(
    exportDraftRecovery(recovered, recovered.missingImages, active())
  ).resolves.toBeInstanceOf(Blob);
});
