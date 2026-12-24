import { mountConnectorLabelEditor } from '@blocksuite/affine-gfx-connector';
import { mountGroupTitleEditor } from '@blocksuite/affine-gfx-group';
import { mountShapeTextEditor } from '@blocksuite/affine-gfx-shape';
import { mountTextElementEditor } from '@blocksuite/affine-gfx-text';
import type {
  ConnectorElementModel,
  FrameBlockModel,
  GroupElementModel,
  ShapeElementModel,
  TextElementModel,
} from '@blocksuite/affine-model';
import { mountFrameTitleEditor } from '@blocksuite/affine-widget-frame-title';
import type { BlockComponent } from '@blocksuite/std';
import { Text } from '@blocksuite/store';
import * as Y from 'yjs';

import type { getSurface } from './edgeless.js';

export type Surface = ReturnType<typeof getSurface>['model'];

/** A text on the canvas: its element, and how it is read and edited. */
export const canvasTexts = {
  shape(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({ type: 'shape', xywh: '[0,0,100,100]' });
    const shape = surface.getElementById(id) as ShapeElementModel;
    return {
      id,
      read: () => shape.text?.toString() ?? '',
      open: () => mountShapeTextEditor(shape, edgeless),
    };
  },
  frame(surface: Surface, edgeless: BlockComponent) {
    const id = doc.addBlock(
      'affine:frame',
      { xywh: '[0,0,200,200]', title: new Text() },
      surface.id
    );
    const frame = doc.getModelById(id) as FrameBlockModel;
    return {
      id,
      read: () => frame.props.title.toString(),
      open: () => mountFrameTitleEditor(frame, edgeless),
    };
  },
  group(surface: Surface, edgeless: BlockComponent) {
    const child = surface.addElement({ type: 'shape', xywh: '[0,0,50,50]' });
    const id = surface.addElement({
      type: 'group',
      title: new Y.Text(),
      children: { [child]: true },
    });
    const group = surface.getElementById(id) as GroupElementModel;
    return {
      id,
      read: () => group.title.toString(),
      open: () => mountGroupTitleEditor(group, edgeless),
    };
  },
  connector(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({
      type: 'connector',
      source: { position: [0, 0] },
      target: { position: [300, 200] },
    });
    const connector = surface.getElementById(id) as ConnectorElementModel;
    return {
      id,
      read: () => connector.text?.toString() ?? '',
      open: () => mountConnectorLabelEditor(connector, edgeless),
    };
  },
  text(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({
      type: 'text',
      xywh: '[0,0,32,32]',
      text: new Y.Text(),
    });
    const text = surface.getElementById(id) as TextElementModel;
    return {
      id,
      read: () => text.text.toString(),
      open: () => mountTextElementEditor(text, edgeless),
    };
  },
};
