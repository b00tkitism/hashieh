import { Text } from '@blocksuite/store';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';

import { wait } from '../utils/common.js';
import { setupEditor } from '../utils/setup.js';

describe.each(['page', 'edgeless'] as const)(
  'in %s mode, after a deletion and its Undo arrive together',
  mode => {
    test('the editor shows and edits what came back', async () => {
      const cleanup = await setupEditor(mode);
      const note = doc.addBlock('affine:note', {}, doc.root);
      const line = doc.addBlock(
        'affine:paragraph',
        { text: new Text('Hello') },
        note
      );
      const child = doc.addBlock(
        'affine:paragraph',
        { text: new Text('Child') },
        line
      );
      await wait();

      // Another person deletes the lines and brings them back while offline.
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(doc.spaceDoc));
      const blocks = other.getMap<Y.Map<unknown>>('blocks');
      for (const removed of [[line, child], [note]]) {
        const history = new Y.UndoManager([blocks]);
        other.transact(() => {
          if (removed.includes(line)) {
            (blocks.get(note)!.get('sys:children') as Y.Array<string>).delete(
              0,
              1
            );
          }
          removed.forEach(id => blocks.delete(id));
        });
        history.undo();
        const before = doc.getModelById(removed[0])!;
        Y.applyUpdate(doc.spaceDoc, Y.encodeStateAsUpdate(other));
        await wait();

        for (const id of [note, line, child]) {
          const component = editor.host!.view.getBlock(id)!;
          expect(component.isConnected).toBe(true);
          expect(component.model).toBe(doc.getModelById(id));
          expect(
            editor.host!.querySelectorAll(`[data-block-id="${id}"]`)
          ).toHaveLength(1);
        }
        expect(doc.getModelById(removed[0])).not.toBe(before);

        const { text } = doc.getModelById(line)!;
        text!.insert('!', text!.length);
        await wait();
        const shown = editor.host!.view.getBlock(line)!.textContent;
        expect(shown).toContain(text!.toString());
        expect(shown).toContain('Child');
        Y.applyUpdate(other, Y.encodeStateAsUpdate(doc.spaceDoc));
        expect(String(blocks.get(line)!.get('prop:text'))).toBe(
          text!.toString()
        );
        history.destroy();
      }
      await cleanup();
    });
  }
);
