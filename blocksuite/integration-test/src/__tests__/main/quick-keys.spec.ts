import {
  focusTextModel,
  getInlineEditorByModel,
} from '@blocksuite/affine-rich-text';
import { IS_MAC } from '@blocksuite/global/env';
import { Text } from '@blocksuite/store';
import { beforeEach, expect, test } from 'vitest';

import { addNote } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

beforeEach(() => setupEditor());

/** Press a key, and wait only as long as the editor draws. */
async function press(key: string, init: KeyboardEventInit = {}) {
  const options = { bubbles: true, cancelable: true, composed: true };
  const target = document.activeElement!;
  const event = new KeyboardEvent('keydown', { ...options, ...init, key });
  if (target.dispatchEvent(event) && key === 'Enter') {
    target.dispatchEvent(
      new InputEvent('beforeinput', {
        ...options,
        inputType: 'insertParagraph',
      })
    );
  }
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

// The browser reports the caret in a new line only with the next frame.
test.each([
  ['Enter', {}],
  ['Enter', { [IS_MAC ? 'metaKey' : 'ctrlKey']: true }],
])(
  '%s %o acts in a line that was made in the same frame',
  async (key, init) => {
    const note = doc.getBlock(addNote(doc))!.model;
    const [line] = note.children;
    doc.updateBlock(line, { text: new Text('abc') });
    const lineEditor = () => getInlineEditorByModel(editor.std, line);
    await expect
      .poll(() => lineEditor()?.rootElement?.textContent)
      .toContain('abc');
    editor.std.host.focus({ preventScroll: true });
    editor.std.event.active = true;
    focusTextModel(editor.std, line.id, 3);
    await expect
      .poll(() => lineEditor()!.getInlineRange())
      .toEqual({ index: 3, length: 0 });
    await press('Enter');
    await press(key, init);
    await press('Enter');
    expect(note.children.map(({ text }) => text?.toString())).toEqual([
      'abc',
      '',
      '',
      '',
    ]);
  }
);
