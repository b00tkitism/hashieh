import type { EdgelessRootBlockComponent } from '@blocksuite/affine/blocks/root';
import type {
  ConnectorElementModel,
  GroupElementModel,
} from '@blocksuite/affine-model';
import type { GfxModel, GfxPrimitiveElementModel } from '@blocksuite/std/gfx';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { createLinkedDocFromEdgelessElements } from '../../../../affine/blocks/root/src/edgeless/configs/toolbar/render-linked-doc.js';
import { duplicate } from '../../../../affine/blocks/root/src/edgeless/utils/clipboard-utils.js';
import { wait } from '../utils/common.js';
import { getDocRootBlock } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

type Surface = EdgelessRootBlockComponent['service']['surface'];

describe('copies of connectors in groups and frames', () => {
  let root: EdgelessRootBlockComponent;
  let written: ClipboardItem | undefined;

  const open = async () => {
    const cleanup = await setupEditor('edgeless');
    root = getDocRootBlock(doc, editor, 'edgeless');
    return cleanup;
  };
  beforeEach(async () => {
    const cleanup = await open();
    written = undefined;
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async items => {
      written = items[0];
    });
    return cleanup;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const surface = () => root.service.surface;
  const element = (id: string) =>
    root.service.gfx.getElementById(id) as GfxModel;
  const addShape = (x: number) =>
    surface().addElement({ type: 'shape', xywh: `[${x},0,100,100]` });
  const connect = (source: string, target: string) =>
    surface().addElement({
      type: 'connector',
      source: { id: source },
      target: { id: target },
    });
  const ofType = <T extends GfxPrimitiveElementModel>(
    type: string,
    from: Surface = surface()
  ) => from.elementModels.filter(model => model.type === type) as T[];

  async function send(type: 'copy' | 'cut', selected: string[]) {
    root.std.event.active = true;
    root.service.gfx.selection.set({ elements: selected, editing: false });
    document.dispatchEvent(
      new ClipboardEvent(type, { bubbles: true, cancelable: true })
    );
    await vi.waitFor(() => expect(written).toBeDefined());
    if (type === 'cut') {
      await vi.waitFor(() =>
        expect(selected.map(element)).toEqual(selected.map(() => null))
      );
    }
  }

  async function paste() {
    const clipboardData = new DataTransfer();
    for (const type of written!.types) {
      const blob = await written!.getType(type);
      clipboardData.setData(type, await blob.text());
    }
    root.std.event.active = true;
    document.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData,
      })
    );
    await wait(200);
  }

  /** A group with two shapes, and a connector from it to a shape outside. */
  async function addGroup() {
    const [a, a2, b] = [0, 200, 600].map(addShape);
    const connector = connect(a, b);
    const group = surface().addElement({
      type: 'group',
      children: new Y.Map([a, a2, connector].map(id => [id, true])),
    });
    await wait(50);
    // The group comes first, so its connector precedes the shape outside.
    return [group, b];
  }

  function expectGroup(ignored: string[] = [], from: Surface = surface()) {
    const isNew = ({ id }: { id: string }) => !ignored.includes(id);
    const [group, ...groups] = ofType<GroupElementModel>('group', from).filter(
      isNew
    );
    const [connector, ...connectors] = ofType<ConnectorElementModel>(
      'connector',
      from
    ).filter(isNew);
    const shapes = ofType('shape', from).filter(isNew);
    expect([groups.length, connectors.length, shapes.length]).toEqual([
      0, 0, 3,
    ]);
    const inside = shapes.filter(({ id }) => group.childIds.includes(id));
    const outside = shapes.find(({ id }) => !group.childIds.includes(id))!;
    expect(inside).toHaveLength(2);
    expect(group.childIds).toHaveLength(3);
    expect(group.childIds).toContain(connector.id);
    expect(inside.map(({ id }) => id)).toContain(connector.source.id);
    expect(connector.target.id).toBe(outside.id);
    return connector;
  }

  test('cut and paste keeps the group and its connector', async () => {
    await send('cut', await addGroup());
    expect(surface().elementModels).toHaveLength(0);
    await paste();
    expect(expectGroup().absolutePath.length).toBeGreaterThan(0);
  });

  test('pasting into another note keeps the group and its connector', async () => {
    await send('copy', await addGroup());
    const cleanup = await open();
    try {
      await paste();
      expect(expectGroup().absolutePath.length).toBeGreaterThan(0);
    } finally {
      await cleanup();
    }
  });

  test('a duplicate is connected to the copies', async () => {
    const selected = await addGroup();
    const old = surface().elementModels.map(({ id }) => id);
    await duplicate(root, selected.map(element));
    expectGroup(old);
  });

  test('a linked doc keeps the group and its connector', async () => {
    const selected = await addGroup();
    const linked = createLinkedDocFromEdgelessElements(
      editor.host!,
      selected.map(element)
    );
    const [target] = linked.getModelsByFlavour('affine:surface');
    expectGroup([], target as Surface);
  });

  test('a connector in a frame can end at that frame', async () => {
    const shape = addShape(100);
    const frame = root.service.crud.addBlock(
      'affine:frame',
      { xywh: '[0,-200,800,600]', index: root.service.generateIndex() },
      surface().id
    );
    const connector = connect(shape, frame);
    doc.updateBlock(frame, {
      childElementIds: { [shape]: true, [connector]: true },
    });
    await wait(50);
    await send('cut', [frame]);
    await paste();
    const [copy] = doc.getModelsByFlavour('affine:frame');
    const [line] = ofType<ConnectorElementModel>('connector');
    expect(copy.id).not.toBe(frame);
    expect(line.source.id).toBe(ofType('shape')[0].id);
    expect(line.target.id).toBe(copy.id);
    expect(line.absolutePath.length).toBeGreaterThan(0);
    expect(
      Object.keys((copy.props as { childElementIds: object }).childElementIds)
    ).toContain(line.id);
  });
});
