/**
 * @vitest-environment happy-dom
 */
import {
  AttachmentBlockModel,
  ImageBlockModel,
} from '@blocksuite/affine/model';
import type * as Adapters from '@blocksuite/affine/shared/adapters';
import { DocModeProvider } from '@blocksuite/affine/shared/services';
import type * as SharedUtils from '@blocksuite/affine/shared/utils';
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';
import { Doc } from 'yjs';

import { extractSelectedContent } from './extract';
import { elementsToCanvas } from './selection-utils';

const fragment = vi.hoisted(() => ({
  addBlock: vi.fn((flavour: string) => flavour),
  getBlocksByFlavour: () => [{ model: { addElement: vi.fn() } }],
  dispose: vi.fn(),
  markdown: vi.fn(),
  initialize: vi.fn(),
}));

vi.mock('@affine/core/modules/workspace/impls/workspace', () => ({
  WorkspaceImpl: class {
    constructor(private readonly options: { rootDoc: Doc }) {}
    meta = { initialize: fragment.initialize };
    createDoc() {
      return { load: vi.fn(), getStore: () => fragment };
    }
    dispose() {
      this.options.rootDoc.destroy();
      fragment.dispose();
    }
  },
}));
vi.mock('@blocksuite/affine/shared/adapters', async importOriginal => ({
  ...(await importOriginal<typeof Adapters>()),
  MarkdownAdapter: class {
    fromDoc = fragment.markdown;
  },
}));
vi.mock('@blocksuite/affine/shared/utils', async importOriginal => ({
  ...(await importOriginal<typeof SharedUtils>()),
  isInsideEdgelessEditor: () => true,
}));
vi.mock('./selection-utils', () => ({
  elementsToCanvas: vi.fn(),
  getSelectedTextContent: vi.fn(),
  getSelectedImagesAsBlobs: vi.fn(),
  getSelectedAttachments: vi.fn(),
}));

const documents = new Set<Doc>();

function image(id: string) {
  const model = Object.create(ImageBlockModel.prototype) as ImageBlockModel;
  Object.defineProperties(model, {
    id: { value: id },
    props: { value: { sourceId: id } },
  });
  return model;
}

function setup() {
  const document = new Doc();
  documents.add(document);
  const first = image('image-a');
  const second = image('image-b');
  const attachment = Object.create(
    AttachmentBlockModel.prototype
  ) as AttachmentBlockModel;
  Object.defineProperties(attachment, {
    id: { value: 'attachment' },
    props: { value: { sourceId: 'original-blob', name: 'original.txt' } },
  });
  const selected = [first, second, attachment];
  const pending = Promise.withResolvers<Blob | null>();
  const getBlob = vi.fn(
    async (_id: string) => new Blob(['image'], { type: 'image/png' })
  );
  getBlob.mockReturnValueOnce(pending.promise as Promise<Blob>);
  const gfx = { selection: { selectedElements: selected } };
  const canvas = {
    toBlob: vi.fn((callback: BlobCallback) =>
      callback(new Blob(['canvas'], { type: 'image/png' }))
    ),
  };
  vi.mocked(elementsToCanvas).mockResolvedValue(
    canvas as unknown as HTMLCanvasElement
  );
  const source = {
    isConnected: true,
    store: {
      id: 'doc-a',
      workspace: { id: 'workspace-a' },
      spaceDoc: document,
      blobSync: { get: getBlob },
      getTransformer: () => ({}),
    },
    std: {
      get: (identifier: unknown) =>
        identifier === DocModeProvider
          ? { getEditorMode: () => 'edgeless' }
          : gfx,
    },
  };
  return {
    host: source as unknown as EditorHost,
    first,
    second,
    attachment,
    selected,
    gfx,
    pending,
    getBlob,
    canvas,
    document,
  };
}

afterEach(() => {
  for (const document of documents) document.destroy();
  documents.clear();
  vi.restoreAllMocks();
  vi.mocked(elementsToCanvas).mockReset();
  fragment.dispose.mockReset();
  fragment.addBlock.mockClear();
  fragment.markdown.mockReset();
  fragment.initialize.mockReset();
});

test('edgeless extraction captures all asset IDs, attachment metadata and canvas members before the first read', async () => {
  const { host, first, second, attachment, selected, gfx, pending, getBlob } =
    setup();
  const extracting = extractSelectedContent(host);
  expect(getBlob.mock.calls.map(([id]) => id)).toEqual(['image-a', 'image-b']);
  const captured = vi.mocked(elementsToCanvas).mock.calls[0][1];
  expect(captured).toEqual([first, second, attachment]);
  expect(captured).not.toBe(selected);
  selected.splice(0, selected.length, image('new-selection'));
  gfx.selection.selectedElements = selected;
  second.props.sourceId = 'later-image';
  attachment.props.name = 'later.txt';
  attachment.props.sourceId = 'later-blob';
  pending.resolve(new Blob(['original'], { type: 'image/png' }));
  expect(await extracting).toMatchObject({
    images: [
      { name: 'selected.png' },
      { name: 'image-a' },
      { name: 'image-b' },
    ],
    attachments: [{ sourceId: 'original-blob', name: 'original.txt' }],
  });
  expect(captured.map(element => element.id)).toEqual([
    'image-a',
    'image-b',
    'attachment',
  ]);
  expect(fragment.dispose).toHaveBeenCalledOnce();
});

test('typing during the edgeless export does not refuse the question', async () => {
  const { host, pending, document } = setup();
  const extracting = extractSelectedContent(host);
  document.getMap('content').set('revision', 'new');
  pending.resolve(new Blob(['image']));
  expect(await extracting).toMatchObject({
    images: [{ name: 'selected.png' }, {}, {}],
  });
});

test.each(['signal', 'destroy'] as const)(
  'edgeless %s cancellation releases the fragment without encoding a late canvas',
  async reason => {
    const { host, pending, canvas, document } = setup();
    const controller = new AbortController();
    const extracting = extractSelectedContent(host, controller.signal);
    const rejected = expect(extracting).rejects.toMatchObject({
      name: 'AbortError',
    });
    if (reason === 'signal') controller.abort();
    else document.destroy();
    await rejected;
    expect(fragment.dispose).toHaveBeenCalledOnce();
    pending.resolve(new Blob(['late']));
    await Promise.resolve();
    expect(canvas.toBlob).not.toHaveBeenCalled();
  }
);

test('an empty edgeless selection creates no fragment or canvas job', async () => {
  const { host, selected } = setup();
  selected.length = 0;
  expect(await extractSelectedContent(host)).toBeNull();
  expect(fragment.addBlock).not.toHaveBeenCalled();
  expect(elementsToCanvas).not.toHaveBeenCalled();
});

test('a failed fragment initialization releases its temporary workspace', async () => {
  const { host } = setup();
  fragment.initialize.mockImplementationOnce(() => {
    throw new Error('initialization failed');
  });
  await expect(extractSelectedContent(host)).rejects.toThrow(
    'initialization failed'
  );
  expect(fragment.dispose).toHaveBeenCalledOnce();
  expect(elementsToCanvas).not.toHaveBeenCalled();
});
