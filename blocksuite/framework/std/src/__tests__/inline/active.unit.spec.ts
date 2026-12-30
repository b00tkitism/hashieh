/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, test } from 'vitest';

import { INLINE_ROOT_ATTR } from '../../inline/consts.js';
import {
  getFocusedDoc,
  isFocusOutside,
  shouldDeactivateEditorOnFocusOut,
} from '../../inline/range/active.js';
import { RANGE_SYNC_EXCLUDE_ATTR } from '../../inline/range/consts.js';

afterEach(() => {
  document.body.replaceChildren();
});

describe('editor active helpers', () => {
  test('keeps editor active when focus moves into an excluded widget', () => {
    const host = document.createElement('editor-host');
    const paragraph = document.createElement('div');
    host.append(paragraph);

    const widgetRoot = document.createElement('div');
    widgetRoot.setAttribute(RANGE_SYNC_EXCLUDE_ATTR, 'true');
    const widgetButton = document.createElement('button');
    widgetRoot.append(widgetButton);

    document.body.append(host, widgetRoot);

    expect(shouldDeactivateEditorOnFocusOut(host, widgetButton)).toBe(false);
  });

  test('keeps editor active when focus stays inside the editor host', () => {
    const host = document.createElement('editor-host');
    const input = document.createElement('input');
    host.append(input);
    document.body.append(host);

    expect(shouldDeactivateEditorOnFocusOut(host, input)).toBe(false);
  });

  test('deactivates editor when focus moves to a regular external control', () => {
    const host = document.createElement('editor-host');
    const paragraph = document.createElement('div');
    host.append(paragraph);

    const externalButton = document.createElement('button');
    document.body.append(host, externalButton);

    expect(shouldDeactivateEditorOnFocusOut(host, externalButton)).toBe(true);
  });

  test('keeps editor active on focusout when related target is null', () => {
    // Focus leaving to nowhere (e.g. block-level selection) must not deactivate
    // the editor via `focusout`; the host `blur` handler owns that case.
    const host = document.createElement('editor-host');
    document.body.append(host);

    expect(shouldDeactivateEditorOnFocusOut(host, null)).toBe(false);
  });

  test('keeps editor active when the related target is not a DOM node', () => {
    const host = document.createElement('editor-host');
    document.body.append(host);

    expect(shouldDeactivateEditorOnFocusOut(host, new EventTarget())).toBe(
      false
    );
  });

  test('knows when a control outside the editor has the focus', () => {
    const add = (parent: Element | ShadowRoot, tag: string) => {
      const element = document.createElement(tag);
      element.tabIndex = -1;
      parent.append(element);
      return element;
    };
    const page = add(document.body, 'div');
    const host = add(page, 'editor-host');
    const line = add(host, 'div');
    const toolbar = add(host, 'div').attachShadow({ mode: 'open' });
    const excluded = add(document.body, 'div');
    excluded.setAttribute(RANGE_SYNC_EXCLUDE_ATTR, 'true');
    const panel = add(document.body, 'div').attachShadow({ mode: 'open' });
    const otherHost = add(document.body, 'editor-host');

    expect(isFocusOutside(line)).toBe(false);
    for (const [element, expected] of [
      [page, false],
      [host, false],
      [line, false],
      [add(toolbar, 'button'), false],
      [add(excluded, 'button'), false],
      [add(document.body, 'button'), true],
      [add(panel, 'button'), true],
      [add(otherHost, 'button'), true],
    ] as const) {
      element.focus();
      expect(isFocusOutside(line)).toBe(expected);
    }

    // Without the focus, an editor can still have the keys.
    (document.activeElement as HTMLElement).blur();
    for (const active of [true, false]) {
      Object.assign(host, { std: { event: { active } } });
      expect(isFocusOutside(line)).toBe(!active);
    }
  });

  test('knows in the text of which document the user is', () => {
    const add = (parent: Element, tag: string, props: object = {}) => {
      const element = Object.assign(document.createElement(tag), props);
      element.tabIndex = -1;
      parent.append(element);
      return element;
    };
    const editable = (parent: Element, props?: object) => {
      const element = add(parent, 'div', props);
      element.setAttribute('contenteditable', 'true');
      return element;
    };
    const doc = {};
    const cellDoc = {};
    const inlineOf = (doc: object) => ({ inlineEditor: { yText: { doc } } });
    const title = editable(document.body, inlineOf(doc));
    title.setAttribute(INLINE_ROOT_ATTR, 'true');
    const host = add(document.body, 'editor-host', {
      store: { spaceDoc: doc },
    });
    const page = editable(host);
    const cell = editable(page, inlineOf(cellDoc));
    cell.setAttribute(INLINE_ROOT_ATTR, 'true');

    for (const [element, expected] of [
      [title, doc],
      [host, doc],
      [page, doc],
      [cell, cellDoc],
      [add(host, 'input'), null],
      [add(document.body, 'button'), null],
      [editable(document.body), null],
    ] as const) {
      element.focus();
      expect(getFocusedDoc()).toBe(expected);
    }
  });
});
