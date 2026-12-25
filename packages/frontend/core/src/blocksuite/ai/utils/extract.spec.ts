/**
 * @vitest-environment happy-dom
 */
import type { EditorHost } from '@blocksuite/affine/std';
import { afterEach, expect, test, vi } from 'vitest';
import { Doc } from 'yjs';

import { extractSelectedContent, getSelectedWords } from './extract';
import {
  getSelectedAttachments,
  getSelectedImagesAsBlobs,
  getSelectedModels,
  getSelectedTextContent,
} from './selection-utils';

vi.mock('./selection-utils', () => ({
  getSelectedAttachments: vi.fn(),
  getSelectedImagesAsBlobs: vi.fn(),
  getSelectedModels: vi.fn(),
  getSelectedTextContent: vi.fn(),
  elementsToCanvas: vi.fn(),
  selectedToCanvas: vi.fn(),
}));

const documents = new Set<Doc>();

function setup() {
  const document = new Doc();
  documents.add(document);
  const mode = { getEditorMode: () => 'page' };
  const source = {
    isConnected: true,
    store: {
      id: 'doc-a',
      workspace: { id: 'workspace-a' },
      spaceDoc: document,
    },
    std: { get: () => mode },
  };
  vi.mocked(getSelectedTextContent).mockImplementation(async (_host, type) =>
    type === 'plain-text' ? 'Original' : '**Original**'
  );
  vi.mocked(getSelectedImagesAsBlobs).mockResolvedValue([]);
  vi.mocked(getSelectedAttachments).mockResolvedValue([]);
  return { host: source as unknown as EditorHost, source, document, mode };
}

afterEach(() => {
  for (const document of documents) document.destroy();
  documents.clear();
  vi.restoreAllMocks();
  vi.mocked(getSelectedTextContent).mockReset();
  vi.mocked(getSelectedImagesAsBlobs).mockReset();
  vi.mocked(getSelectedAttachments).mockReset();
});

test('all page selection representations are captured before an asynchronous export yields', async () => {
  const { host } = setup();
  const text = Promise.withResolvers<string>();
  let selected = 'original';
  vi.mocked(getSelectedTextContent).mockImplementation((_host, type) =>
    type === 'plain-text'
      ? text.promise
      : Promise.resolve(selected + ' markdown')
  );
  vi.mocked(getSelectedImagesAsBlobs).mockImplementation(async () => [
    new File(['image'], selected + '.png'),
  ]);
  vi.mocked(getSelectedAttachments).mockImplementation(async () => [
    { sourceId: selected, name: selected + '.txt' },
  ]);
  const extracting = extractSelectedContent(host);
  selected = 'newer';
  text.resolve('original text');
  expect(await extracting).toMatchObject({
    quote: 'original text',
    markdown: 'original markdown',
    images: [{ name: 'original.png' }],
    attachments: [{ sourceId: 'original', name: 'original.txt' }],
  });
});

test.each([
  'abort',
  'document-destroy',
  'host',
  'store',
  'disconnect',
] as const)(
  'selection export cannot complete after %s invalidation',
  async reason => {
    const { host, source, document } = setup();
    const pending = Promise.withResolvers<string>();
    vi.mocked(getSelectedTextContent).mockReturnValueOnce(pending.promise);
    const controller = new AbortController();
    const result = extractSelectedContent(host, controller.signal).then(
      value => ({ value }),
      error => ({ error })
    );
    if (reason === 'abort') controller.abort();
    else if (reason === 'document-destroy') document.destroy();
    else if (reason === 'host') source.store.id = 'doc-b';
    else if (reason === 'store') source.store = { ...source.store };
    else source.isConnected = false;
    pending.resolve('Original');
    expect(await result).toMatchObject({ error: { name: 'AbortError' } });
  }
);

test('typing during the export does not refuse the question', async () => {
  const { host, document } = setup();
  const pending = Promise.withResolvers<string>();
  vi.mocked(getSelectedTextContent).mockReturnValueOnce(pending.promise);
  const extracting = extractSelectedContent(host);
  for (const letter of 'abc') document.getMap('content').set('value', letter);
  pending.resolve('Original');
  expect(await extracting).toMatchObject({ quote: 'Original' });
});

test('the words of a selection are there at once', () => {
  const { host, mode } = setup();
  vi.mocked(getSelectedModels).mockReturnValue([
    { text: 'First' },
    {},
    { text: 'Second' },
  ] as never);
  expect(getSelectedWords(host)).toBe('First\nSecond');
  mode.getEditorMode = () => 'edgeless';
  Object.assign(mode, {
    selection: { selectedElements: [{ text: 'Shape' }, { id: 'connector' }] },
  });
  expect(getSelectedWords(host)).toBe('Shape');
});

test('pre-aborted extraction starts no exporters', async () => {
  const { host } = setup();
  const controller = new AbortController();
  controller.abort();
  await expect(extractSelectedContent(host, controller.signal)).rejects.toBe(
    controller.signal.reason
  );
  expect(getSelectedTextContent).not.toHaveBeenCalled();
  expect(getSelectedImagesAsBlobs).not.toHaveBeenCalled();
  expect(getSelectedAttachments).not.toHaveBeenCalled();
});

test('a successful export releases its listener', async () => {
  const { host, document } = setup();
  const subscribe = vi.spyOn(document, 'on');
  const unsubscribe = vi.spyOn(document, 'off');
  expect(await extractSelectedContent(host)).toMatchObject({
    quote: 'Original',
    markdown: '**Original**',
  });
  // Other people go on typing during that.
  expect(subscribe).not.toHaveBeenCalledWith('update', expect.any(Function));
  expect(unsubscribe).toHaveBeenCalledWith('destroy', expect.any(Function));
});
