import { TextSelection } from '@blocksuite/std';
import { type BlockModel, Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import { WorkspaceBinding } from '../../../../../packages/frontend/plugin-host/src/workspace.js';
import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

const plugin = 'org.example.caret';

describe('the caret while a plugin edits the same paragraph', () => {
  let binding: WorkspaceBinding;
  let id: string;

  beforeEach(async () => {
    const cleanup = await setupEditor('page');
    binding = new WorkspaceBinding();
    const detach = binding.attach(doc.spaceDoc, doc.history.undoManager);
    const note = doc.getModelById(addNote(doc)) as BlockModel;
    id = doc.addBlock(
      'affine:paragraph',
      { text: new Text('Hello world') },
      note
    );
    await vi.waitFor(() => expect(element()).toBeTruthy());
    doc.resetHistory();
    return async () => {
      detach();
      await cleanup();
    };
  });

  const element = () =>
    editor.std.view.getBlock(id)?.querySelector('rich-text');
  const text = () => doc.getModelById(id)!.text!.yText;
  const write = (fn: () => void) => binding.transact(doc.spaceDoc, plugin, fn);

  async function select(index: number, length = 0) {
    await page.elementLocator(element()!).click();
    const { selection } = editor.std;
    const range = selection.create(TextSelection, {
      from: { blockId: id, index, length },
      to: null,
    });
    selection.setGroup('note', [range]);
    editor.host!.range.syncTextSelectionToRange(range);
    await wait(50);
  }

  const caret = () => element()!.inlineEditor!.getInlineRange();

  test('text inserted before the caret moves it along', async () => {
    await select(8);
    write(() => text().insert(0, 'Oh, '));
    await wait(50);
    expect(caret()).toEqual({ index: 12, length: 0 });
    await userEvent.keyboard('X');
    await wait(50);
    expect(text().toString()).toBe('Oh, Hello woXrld');
  });

  test('a selection stays on the same words', async () => {
    await select(1, 4);
    write(() => {
      text().insert(0, 'Say: ');
      text().insert(text().length, '!');
    });
    await wait(50);
    expect(caret()).toEqual({ index: 6, length: 4 });
  });

  test('the editor still places the caret itself for its own edits', async () => {
    await select(8);
    doc.transact(() => text().insert(0, 'Oh, '));
    await wait(50);
    expect(caret()).toEqual({ index: 8, length: 0 });
  });

  test('a button outside keeps the focus unless the editor makes the change', async () => {
    await select(8);
    const button = document.createElement('button');
    document.body.append(button);
    try {
      button.focus();
      write(() => text().insert(0, 'Oh, '));
      await wait(50);
      expect(document.activeElement).toBe(button);
      element()!.inlineEditor!.render();
      await wait(50);
      expect(document.activeElement).toBe(button);
      // The user comes back with the keyboard, or a dialog returns the focus.
      editor.host!.focus();
      await wait(50);
      expect(caret()).toEqual({ index: 12, length: 0 });
      await userEvent.keyboard('X');
      await wait(50);
      expect(text().toString()).toBe('Oh, Hello woXrld');
      button.focus();
      // For example a menu that formats the text, and stays open.
      doc.transact(() => text().format(0, 2, { bold: true }));
      await wait(50);
      expect(document.activeElement).not.toBe(button);
      expect(caret()).toEqual({ index: 13, length: 0 });
    } finally {
      button.remove();
    }
  });

  test('a selection that the plugin sets right after its write wins', async () => {
    await select(8);
    write(() => text().insert(0, 'Oh, '));
    const { selection } = editor.std;
    selection.setGroup('note', [
      selection.create(TextSelection, {
        from: { blockId: id, index: 2, length: 0 },
        to: null,
      }),
    ]);
    await wait(100);
    expect(selection.find(TextSelection)?.from.index).toBe(2);
    expect(caret()).toEqual({ index: 2, length: 0 });
  });

  test('a failed write leaves the caret where it was', async () => {
    await select(8);
    expect(() =>
      write(() => {
        text().delete(0, text().length);
        throw new Error('failed');
      })
    ).toThrow('failed');
    await wait(50);
    expect(text().toString()).toBe('Hello world');
    expect(caret()).toEqual({ index: 8, length: 0 });
  });

  test('an input rule that waits for a microtask keeps the caret', async () => {
    await select(5);
    const rule = () => {
      const at = text().toString().indexOf('->');
      if (at >= 0) {
        queueMicrotask(() =>
          write(() => {
            text().insert(at, '→');
            text().delete(at + 1, 2);
          })
        );
      }
    };
    doc.spaceDoc.on('afterTransaction', rule);
    await userEvent.keyboard('->');
    await wait(100);
    doc.spaceDoc.off('afterTransaction', rule);
    expect(text().toString()).toBe('Hello→ world');
    expect(caret()).toEqual({ index: 6, length: 0 });
    await userEvent.keyboard('X');
    await wait(50);
    expect(text().toString()).toBe('Hello→X world');
  });
});
