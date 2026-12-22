import type { EdgelessRootBlockComponent } from '@blocksuite/affine/blocks/root';
import type { NoteBlockModel } from '@blocksuite/affine/model';
import { TextSelection } from '@blocksuite/std';
import type { GfxModel } from '@blocksuite/std/gfx';
import { InteractivityIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  createLinkedDocFromEdgelessElements,
  createLinkedDocFromNote,
} from '../../../../affine/blocks/root/src/edgeless/configs/toolbar/render-linked-doc.js';
import { addNote, getDocRootBlock } from '../utils/edgeless.js';
import { getRecord, installRecords, setRecord } from '../utils/records.js';
import { setupEditor } from '../utils/setup.js';

const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

describe('plugin records on the canvas', () => {
  let service: EdgelessRootBlockComponent['service'];
  let written: ClipboardItem | undefined;

  beforeEach(async () => {
    const cleanup = await setupEditor('edgeless');
    service = getDocRootBlock(doc, editor, 'edgeless').service;
    const uninstall = installRecords(service.std);
    written = undefined;
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async items => {
      written = items[0];
    });
    return async () => {
      uninstall();
      await cleanup();
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function addImage(padding = 0) {
    const bytes = Uint8Array.from(atob(png), c => c.charCodeAt(0));
    const blob = new Blob([bytes, new Uint8Array(padding)], {
      type: 'image/png',
    });
    return service.crud.addBlock(
      'affine:image',
      {
        sourceId: await doc.blobSync.set(blob),
        xywh: '[0,0,100,100]',
        width: 100,
        height: 100,
        size: blob.size,
        index: service.generateIndex(),
      },
      service.surface.id
    );
  }

  async function addPdf() {
    const blob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    return service.crud.addBlock(
      'affine:attachment',
      {
        name: 'paper.pdf',
        type: blob.type,
        size: blob.size,
        sourceId: await doc.blobSync.set(blob),
        xywh: '[0,0,200,100]',
        index: service.generateIndex(),
      },
      service.surface.id
    );
  }

  const ids = (flavour: string) =>
    doc.getModelsByFlavour(flavour).map(model => model.id);

  async function send(type: 'copy' | 'cut', selected: string[]) {
    service.std.event.active = true;
    service.gfx.selection.set({ elements: selected, editing: false });
    document.dispatchEvent(
      new ClipboardEvent(type, { bubbles: true, cancelable: true })
    );
    await vi.waitFor(() => expect(written).toBeDefined());
  }

  // Put what the editor wrote back on the clipboard, as a browser would.
  async function pasteEvent() {
    const clipboardData = new DataTransfer();
    for (const type of written!.types) {
      const blob = await written!.getType(type);
      if (type.startsWith('text/')) {
        clipboardData.setData(type, await blob.text());
      } else {
        clipboardData.items.add(new File([blob], 'image', { type }));
      }
    }
    return new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData,
    });
  }

  async function paste(flavour: string, before: string[]) {
    service.std.event.active = true;
    document.dispatchEvent(await pasteEvent());
    return vi.waitFor(() => {
      const added = ids(flavour).filter(id => !before.includes(id));
      expect(added).toHaveLength(1);
      return added[0];
    });
  }

  test('cutting and pasting one image moves its records', async () => {
    const id = await addImage();
    setRecord(doc, id, { scene: ['old'] });
    await send('cut', [id]);
    await vi.waitFor(() => expect(ids('affine:image')).toEqual([]));
    expect(getRecord(doc, id)).toBeUndefined();

    doc.captureSync();
    const pasted = await paste('affine:image', []);
    expect(getRecord(doc, pasted)).toEqual({ scene: ['old'] });

    // The image and its records are one Undo step.
    doc.undo();
    expect(ids('affine:image')).toEqual([]);
    expect(getRecord(doc, pasted)).toBeUndefined();
    doc.redo();
    expect(ids('affine:image')).toEqual([pasted]);
    expect(getRecord(doc, pasted)).toEqual({ scene: ['old'] });
  });

  test('copies have independent records', async () => {
    const image = await addImage();
    const pdf = await addPdf();
    setRecord(doc, image, 'image');
    setRecord(doc, pdf, 'pdf');
    await send('copy', [image, pdf]);
    const attachment = await paste('affine:attachment', [pdf]);
    const picture = ids('affine:image').find(id => id !== image)!;
    expect(getRecord(doc, attachment)).toBe('pdf');
    expect(getRecord(doc, picture)).toBe('image');
    setRecord(doc, picture, 'edited');
    expect(getRecord(doc, image)).toBe('image');
  });

  test('copying a note keeps the records of the blocks inside it', async () => {
    const note = addNote(doc, { xywh: '[0,0,400,200]' });
    const outer = doc.addBlock(
      'affine:paragraph',
      { text: new Text('outer') },
      note
    );
    const inner = doc.addBlock(
      'affine:paragraph',
      { text: new Text('inner') },
      outer
    );
    setRecord(doc, outer, 'outer');
    setRecord(doc, inner, 'inner');
    await send('copy', [note]);
    const pasted = await paste('affine:note', [note]);
    const paragraphs = await vi.waitFor(() => {
      const paragraph = doc
        .getModelById(pasted)!
        .children.find(child => child.text?.toString() === 'outer');
      expect(paragraph?.children).toHaveLength(1);
      return [paragraph!, paragraph!.children[0]];
    });
    await vi.waitFor(() =>
      expect(paragraphs.map(({ id }) => getRecord(doc, id))).toEqual([
        'outer',
        'inner',
      ])
    );
  });

  test('Alt-drag clones records', async () => {
    const image = await addImage();
    setRecord(doc, image, 'image');
    const interactivity = service.std.get(InteractivityIdentifier);
    const { elements } = (await interactivity.requestElementClone({
      elements: [doc.getModelById(image) as unknown as GfxModel],
    }))!;
    expect(elements).toHaveLength(1);
    expect(elements[0].id).not.toBe(image);
    expect(getRecord(doc, elements[0].id)).toBe('image');
  });

  test('records follow an image into another document', async () => {
    const id = await addImage();
    setRecord(doc, id, 'image');
    await send('copy', [id]);
    const event = await pasteEvent();
    const cleanup = await setupEditor('edgeless');
    service = getDocRootBlock(doc, editor, 'edgeless').service;
    const uninstall = installRecords(service.std);
    try {
      expect(ids('affine:image')).toEqual([]);
      service.std.event.active = true;
      document.dispatchEvent(event);
      const pasted = await vi.waitFor(() => {
        const [added] = ids('affine:image');
        expect(added).toBeTruthy();
        return added;
      });
      expect(getRecord(doc, pasted)).toBe('image');
    } finally {
      uninstall();
      await cleanup();
    }
  });

  test('a canvas image pasted into a page keeps its records', async () => {
    const id = await addImage();
    setRecord(doc, id, 'image');
    await send('copy', [id]);
    const event = await pasteEvent();
    const cleanup = await setupEditor('page');
    const uninstall = installRecords(editor.std);
    try {
      const note = doc.getModelById(addNote(doc))!;
      const blockId = note.children[0].id;
      await vi.waitFor(() =>
        expect(editor.std.view.getBlock(blockId)).toBeTruthy()
      );
      editor.std.event.active = true;
      editor.std.selection.setGroup('note', [
        editor.std.selection.create(TextSelection, {
          from: { blockId, index: 0, length: 0 },
          to: null,
        }),
      ]);
      document.dispatchEvent(event);
      await vi.waitFor(() => {
        const images = ids('affine:image');
        expect(images).toHaveLength(1);
        expect(getRecord(doc, images[0])).toBe('image');
      });
      expect(note.children.map(({ flavour }) => flavour)).toContain(
        'affine:image'
      );
    } finally {
      uninstall();
      await cleanup();
    }
  });

  test('an image too large for the snapshot still pastes in another workspace', async () => {
    const id = await addImage(4 * 1024 * 1024 + 1);
    setRecord(doc, id, 'image');
    await send('copy', [id]);
    const event = await pasteEvent();
    const cleanup = await setupEditor('edgeless');
    service = getDocRootBlock(doc, editor, 'edgeless').service;
    try {
      service.std.event.active = true;
      document.dispatchEvent(event);
      await vi.waitFor(() => expect(ids('affine:image')).toHaveLength(1), {
        timeout: 5000,
      });
    } finally {
      await cleanup();
    }
  });

  test('turning a note into a linked doc keeps its records', async () => {
    const note = doc.getModelById(
      addNote(doc, { xywh: '[0,0,400,200]' })
    ) as NoteBlockModel;
    const [paragraph] = note.children;
    doc.updateBlock(paragraph, { text: new Text('text') });
    setRecord(doc, paragraph.id, 'kept');
    const linked = createLinkedDocFromNote(doc, note);
    const copy = await vi.waitFor(() => {
      const [found] = linked!.getModelsByFlavour('affine:paragraph');
      expect(found).toBeTruthy();
      return found;
    });
    expect(copy.id).not.toBe(paragraph.id);
    expect(getRecord(linked!, copy.id)).toBe('kept');
  });

  test('copying canvas elements into a linked doc keeps their records', async () => {
    const id = await addImage();
    setRecord(doc, id, 'kept');
    const linked = createLinkedDocFromEdgelessElements(editor.host!, [
      doc.getModelById(id) as unknown as GfxModel,
    ]);
    const [copy] = linked.getModelsByFlavour('affine:image');
    expect(getRecord(linked, copy.id)).toBe('kept');
  });

  test('an image without records is still a plain image file', async () => {
    const id = await addImage();
    await send('copy', [id]);
    expect(written!.types).toEqual(['image/png']);
    const pasted = await paste('affine:image', [id]);
    expect(pasted).not.toBe(id);
  });
});
