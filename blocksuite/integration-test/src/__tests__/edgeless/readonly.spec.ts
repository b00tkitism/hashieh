import type { EdgelessRootBlockComponent } from '@blocksuite/affine/blocks/root';
import { DefaultTool } from '@blocksuite/affine/blocks/surface';
import { BrushTool, EraserTool } from '@blocksuite/affine/gfx/brush';
import { ConnectorTool } from '@blocksuite/affine/gfx/connector';
import { mountShapeTextEditor, ShapeTool } from '@blocksuite/affine/gfx/shape';
import { ConnectorMode, ShapeType } from '@blocksuite/affine-model';
import type { GfxModel } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';

import {
  drag,
  pointerdown,
  pointermove as hover,
  pointerup,
  wait,
} from '../utils/common.js';
import { addNote, getDocRootBlock } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

/** Move while the button or the finger is down. */
const pointermove: typeof hover = (target, position, options) =>
  hover(target, position, {
    buttons: 1,
    isPrimary: true,
    pointerId: 1,
    pointerType: 'mouse',
    ...options,
  });

describe('read-only board', () => {
  let root: EdgelessRootBlockComponent;

  beforeEach(async () => {
    const cleanup = await setupEditor('edgeless');
    root = getDocRootBlock(doc, editor, 'edgeless');
    root.gfx.viewport.setViewport(1, [
      root.gfx.viewport.width / 2,
      root.gfx.viewport.height / 2,
    ]);
    return cleanup;
  });

  const saved = () => doc.spaceDoc.getMap('blocks').toJSON();
  const toolName = () => root.gfx.tool.currentToolName$.peek();
  const shape = (xywh: string, props = {}) =>
    root.gfx.surface!.addElement({
      type: 'shape',
      shapeType: 'rect',
      filled: true,
      xywh,
      ...props,
    });

  /** Each is at 200, 200 and returns what is dragged there. */
  const things: Record<string, () => string> = {
    shape: () => shape('[150,150,100,100]'),
    brush: () =>
      root.gfx.surface!.addElement({
        type: 'brush',
        lineWidth: 20,
        points: [
          [150, 200],
          [200, 200],
          [250, 200],
        ],
      }),
    connector: () =>
      root.gfx.surface!.addElement({
        type: 'connector',
        mode: ConnectorMode.Straight,
        strokeWidth: 10,
        source: { position: [150, 200] },
        target: { position: [250, 200] },
      }),
    'shape with a connector': () => {
      const id = shape('[150,150,100,100]');
      root.gfx.surface!.addElement({
        type: 'connector',
        source: { id },
        target: { id: shape('[500,150,100,100]') },
      });
      return id;
    },
    group: () => {
      const ids = [shape('[150,150,100,100]'), shape('[300,150,100,100]')];
      return root.gfx.surface!.addElement({
        type: 'group',
        children: new Y.Map(ids.map(id => [id, true])),
      });
    },
    'mind map': () =>
      root.gfx.surface!.addElement({
        type: 'mindmap',
        children: {
          text: 'root',
          xywh: '[130,170,140,60]',
          children: [{ text: 'leaf' }],
        },
      }),
    note: () => addNote(doc, { xywh: '[150,150,400,100]' }),
    frame: () => {
      const id = shape('[160,160,50,50]');
      return doc.addBlock(
        'affine:frame',
        {
          title: new Text('Frame'),
          xywh: '[150,150,200,200]',
          childElementIds: { [id]: true },
        },
        doc.getModelsByFlavour('affine:surface')[0].id
      );
    },
    text: () => {
      const id = doc.addBlock(
        'affine:edgeless-text',
        { xywh: '[150,180,200,40]' },
        doc.getModelsByFlavour('affine:surface')[0].id
      );
      doc.addBlock('affine:paragraph', { text: new Text('Text') }, id);
      return id;
    },
  };

  const at = { x: 200, y: 200 };
  const place = (id: string) => root.gfx.getElementById<GfxModel>(id)!.xywh;

  describe.each(Object.keys(things))('%s', name => {
    let id: string;
    let before: unknown;

    beforeEach(async () => {
      id = things[name]();
      await wait(100);
      root.gfx.selection.set({ elements: [id] });
      doc.captureSync();
      await wait(50);
      before = saved();
    });

    test('a drag that is going on ends without a change', async () => {
      const place0 = place(id);
      pointerdown(root.host, at);
      pointermove(root.host, at);
      for (const by of [20, 40, 60]) {
        pointermove(root.host, { x: at.x + by, y: at.y + by });
      }
      await wait();
      expect(place(id)).not.toBe(place0);

      doc.readonly = true;
      expect(saved()).toEqual(before);
      pointermove(root.host, { x: 400, y: 400 });
      pointerup(root.host, { x: 400, y: 400 });
      await wait(100);
      expect(place(id)).toBe(place0);
      expect(saved()).toEqual(before);

      // Without a reload.
      doc.readonly = false;
      expect(toolName()).toBe('default');
      root.gfx.selection.set({ elements: [id] });
      drag(root.host, at, { x: 260, y: 260 });
      await wait(50);
      expect(place(id)).not.toBe(place0);
      doc.undo();
      await wait(50);
      expect(saved()).toEqual(before);
    });

    test('a mouse, a finger or a pen moves nothing', async () => {
      doc.readonly = true;
      expect(toolName()).toBe('pan');
      for (const pointerType of ['mouse', 'touch', 'pen']) {
        const options = { isPrimary: true, pointerId: 7, pointerType };
        // The key V chooses this tool also now.
        root.gfx.tool.setTool(DefaultTool);
        root.gfx.selection.set({ elements: [id] });
        pointerdown(root.host, at, options);
        for (const by of [0, 20, 40, 60]) {
          pointermove(root.host, { x: at.x + by, y: at.y }, options);
        }
        pointerup(root.host, { x: 260, y: 200 }, options);
        await wait(50);
        expect(saved()).toEqual(before);
      }
    });

    test('no key changes it', async () => {
      doc.readonly = true;
      root.std.event.active = true;
      root.gfx.tool.setTool(DefaultTool);
      const keys =
        'Backspace Delete Enter Tab a f k - 1 t n p e c Shift+s Ctrl+z ' +
        'Ctrl+y Ctrl+g Ctrl+Shift+g ArrowUp ArrowLeft Shift+ArrowRight';
      for (const combination of keys.split(' ')) {
        root.gfx.selection.set({ elements: [id] });
        const parts = combination.split('+');
        const key = parts.at(-1)!;
        document.dispatchEvent(
          new KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ctrlKey: parts.includes('Ctrl'),
            shiftKey: parts.includes('Shift'),
          })
        );
        await wait();
        expect(toolName(), combination).toBe('default');
      }
      await wait(100);
      expect(saved()).toEqual(before);
    });

    test('changes from other people still arrive', () => {
      doc.readonly = true;
      const other = new Y.Doc();
      Y.applyUpdate(other, Y.encodeStateAsUpdate(doc.spaceDoc));
      other.on('update', update => Y.applyUpdate(doc.spaceDoc, update));
      const blocks = other.getMap<Y.Map<unknown>>('blocks');
      const note = new Y.Map<unknown>([
        ['sys:id', 'from-afar'],
        ['sys:flavour', 'affine:note'],
        ['sys:version', 1],
        ['sys:children', new Y.Array()],
        ['prop:xywh', '[900,900,100,100]'],
      ]);
      other.transact(() => {
        blocks.set('from-afar', note);
        const page = [...blocks.values()].find(
          block => block.get('sys:flavour') === 'affine:page'
        )!;
        (page.get('sys:children') as Y.Array<string>).push(['from-afar']);
      });
      expect(place('from-afar')).toBe('[900,900,100,100]');
    });
  });

  test.each([
    ['brush', () => root.gfx.tool.setTool(BrushTool)],
    [
      'shape',
      () => root.gfx.tool.setTool(ShapeTool, { shapeName: ShapeType.Rect }),
    ],
    [
      'connector',
      () => root.gfx.tool.setTool(ConnectorTool, { mode: ConnectorMode.Curve }),
    ],
    ['eraser', () => root.gfx.tool.setTool(EraserTool)],
  ])('what the %s has begun is gone', async (_, choose) => {
    shape('[150,150,100,100]');
    await wait(50);
    const before = saved();
    choose();
    pointerdown(root.host, { x: 120, y: 200 });
    for (const x of [120, 160, 200, 300]) {
      pointermove(root.host, { x, y: 230 });
      await wait();
    }
    doc.readonly = true;
    expect(saved()).toEqual(before);
    pointermove(root.host, { x: 400, y: 400 });
    pointerup(root.host, { x: 400, y: 400 });
    await wait(50);
    expect(saved()).toEqual(before);
    expect(toolName()).toBe('pan');
    doc.readonly = false;
    expect(toolName()).toBe('default');
  });

  test.each(['resize', 'rotate'] as const)('a %s ends', async kind => {
    const id = things.shape();
    await wait(50);
    const before = saved();
    root.gfx.selection.set({ elements: [id] });
    await wait(100);
    const corner = root.host
      .querySelector('edgeless-selected-rect')!
      .shadowRoot!.querySelector<HTMLElement>(
        `.handle[aria-label="bottom-right"] .${kind}`
      )!;
    const bounds = corner.getBoundingClientRect();
    const host = root.host.getBoundingClientRect();
    const from = { x: bounds.x - host.x, y: bounds.y - host.y };
    corner.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        clientX: bounds.x,
        clientY: bounds.y,
        composed: true,
        isPrimary: true,
        pointerId: 1,
      })
    );
    for (const by of [10, 20, 40]) {
      pointermove(root.host, { x: from.x + by, y: from.y + by / 2 });
    }
    await wait();
    const model = root.gfx.getElementById<GfxModel>(id)!;
    const now = () => [model.xywh, 'rotate' in model && model.rotate];
    expect(now()).not.toEqual(['[150,150,100,100]', 0]);
    doc.readonly = true;
    expect(now()).toEqual(['[150,150,100,100]', 0]);
    pointermove(root.host, { x: 500, y: 500 });
    pointerup(root.host, { x: 500, y: 500 });
    await wait(50);
    expect(now()).toEqual(['[150,150,100,100]', 0]);
    expect(saved()).toEqual(before);
  });

  test('an earlier step stays, also right before the drag', async () => {
    const id = things.shape();
    await wait(50);
    root.gfx.selection.set({ elements: [id] });
    root.service.crud.updateElement(id, { xywh: '[140,150,100,100]' });
    pointerdown(root.host, at);
    pointermove(root.host, at);
    pointermove(root.host, { x: 250, y: 250 });
    pointermove(root.host, { x: 300, y: 300 });
    expect(place(id)).toBe('[240,250,100,100]');
    doc.readonly = true;
    expect(place(id)).toBe('[140,150,100,100]');
  });

  describe('what is done stays', () => {
    const finger = (pointerId: number) => ({
      isPrimary: true,
      pointerId,
      pointerType: 'touch',
    });
    const dragged = '[210,210,100,100]';
    let id: string;

    /** Draws two shapes and drags the first one. */
    const work = async (options = finger(12)) => {
      shape('[400,150,100,100]');
      doc.captureSync();
      shape('[550,150,100,100]');
      await wait(50);
      root.gfx.selection.set({ elements: [id] });
      pointerdown(root.host, at, options);
      for (const by of [0, 20, 40, 60]) {
        pointermove(root.host, { x: at.x + by, y: at.y + by }, options);
      }
      pointerup(root.host, { x: 260, y: 260 }, options);
      await wait(100);
      expect(place(id)).toBe(dragged);
    };

    const switchOnAndOff = async () => {
      const before = saved();
      doc.readonly = true;
      await wait(50);
      expect(saved()).toEqual(before);
      doc.readonly = false;
      await wait(50);
      expect(saved()).toEqual(before);
    };

    beforeEach(async () => {
      id = things.shape();
      doc.captureSync();
      await wait(50);
    });

    // The panel of the AI and the editor of a formula do this.
    test.each(['pointerup', 'pointercancel'])(
      'after a tap on a panel that stops %s',
      async type => {
        const panel = document.createElement('div');
        root.host.append(panel);
        panel.addEventListener(type, event => event.stopPropagation());
        pointerdown(panel, { x: 0, y: 0 }, finger(11));
        panel.dispatchEvent(
          new PointerEvent(type, { bubbles: true, ...finger(11) })
        );
        panel.remove();
        // Without a further finger, which would start anew.
        shape('[400,150,100,100]');
        await wait(50);
        await switchOnAndOff();
      }
    );

    test('after a finger whose end nobody has seen', async () => {
      pointerdown(root.host, { x: 700, y: 500 }, finger(11));
      await work();
      await switchOnAndOff();
    });

    test('after a click whose end a menu of the browser has taken', async () => {
      pointerdown(root.host, { x: 700, y: 500 });
      hover(root.host, { x: 710, y: 500 });
      shape('[400,150,100,100]');
      await wait(50);
      await switchOnAndOff();
    });

    test('and only the drag that is going on is taken back', async () => {
      doc.resetHistory();
      pointerdown(root.host, { x: 700, y: 500 }, finger(11));
      await work();
      const before = saved();
      pointerdown(root.host, { x: 260, y: 260 }, finger(13));
      for (const x of [260, 300, 340, 380]) {
        pointermove(root.host, { x, y: 260 }, finger(13));
      }
      await wait();
      const further = place(id);
      expect(further).not.toBe(dragged);
      doc.readonly = true;
      await wait(50);
      expect(saved()).toEqual(before);
      // Nothing is lost for good.
      doc.readonly = false;
      doc.redo();
      expect(place(id)).toBe(further);
    });
  });

  test('nothing is pasted', async () => {
    const paste = async () => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', 'Pasted');
      root.std.event.active = true;
      document.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData,
        })
      );
      await wait(200);
    };
    const before = saved();
    doc.readonly = true;
    await paste();
    expect(saved()).toEqual(before);
    doc.readonly = false;
    await paste();
    expect(saved()).not.toEqual(before);
  });

  test('an open text closes', async () => {
    const id = shape('[150,150,100,100]', { text: new Y.Text('Text') });
    await wait(50);
    mountShapeTextEditor(root.gfx.getElementById(id), root);
    await wait(100);
    expect(root.querySelector('edgeless-shape-text-editor')).not.toBeNull();
    doc.readonly = true;
    await wait(50);
    expect(root.querySelector('edgeless-shape-text-editor')).toBeNull();
  });
});
