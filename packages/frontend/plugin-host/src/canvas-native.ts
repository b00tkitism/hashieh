import { ConnectorPathGenerator } from '@blocksuite/affine/gfx/connector';
import { handleLayout } from '@blocksuite/affine/gfx/mindmap';
import { normalizeTextBound } from '@blocksuite/affine/gfx/text';
import { Bound, type PointLocation, Vec } from '@blocksuite/affine/global/gfx';
import {
  ConnectorElementModel,
  type FontFamily,
  type FontStyle,
  type FontWeight,
  type MindmapElementModel,
  shapeMethods,
} from '@blocksuite/affine/model';
import {
  generateKeyBetweenV2,
  type GfxModel,
} from '@blocksuite/affine/std/gfx';
import type * as Y from 'yjs';

export type Box = { x: number; y: number; w: number; h: number };
export type Font = {
  fontFamily: string;
  fontSize: number;
  fontStyle: string;
  fontWeight: string;
};
export type Edge = {
  mode: number;
  source: { id?: string; position?: number[] };
  target: { id?: string; position?: number[] };
};

// The editor's own geometry and ordering. It arrives with the mounted editor,
// so the host does not load editor code before the app starts.
export const canvasTools = {
  // The route a connector will take, and where that puts its label. The editor
  // works this out only after the transaction, too late for the same Undo step.
  route(edge: Edge, element: (id: string) => unknown, model?: unknown) {
    const connector = {
      ...edge,
      xywh: '[0,0,0,0]',
      path: [] as PointLocation[],
    };
    ConnectorPathGenerator.updatePath(
      connector as unknown as Parameters<
        typeof ConnectorPathGenerator.updatePath
      >[0],
      null,
      id => element(id) as GfxModel | null
    );
    const bound = Bound.deserialize(connector.xywh);
    const { x, y, w, h } = bound;
    if (!(model instanceof ConnectorElementModel) || !model.hasLabel()) {
      return { box: { x, y, w, h } };
    }
    // Follows ConnectorPathGenerator.updatePath.
    const [, , width, height] = model.labelXYWH ?? [0, 0, 0, 0];
    const [left, top] = model.getPointByOffsetDistance.call(
      {
        mode: edge.mode,
        absolutePath: connector.path.map(point =>
          point.clone().setVec(Vec.add(point, [x, y]))
        ),
        x,
        y,
        w,
        h,
      } as ConnectorElementModel,
      model.labelOffset.distance
    );
    const label = [left - width / 2, top - height / 2, width, height] as const;
    const all = bound.unite(new Bound(...label));
    return { box: { x: all.x, y: all.y, w: all.w, h: all.h }, label };
  },
  // Stands in for a group whose size is still the one before the transaction.
  resized: (group: object, { x, y, w, h }: Box): unknown =>
    Object.create(group, {
      xywh: { value: new Bound(x, y, w, h).serialize() },
    }),
  // Stands in for an element that has data but no model yet. It answers what
  // route asks about an endpoint.
  shape(type: string, xywh: string, rotate = 0) {
    const { x, y, w, h } = Bound.deserialize(xywh);
    const methods =
      shapeMethods[type as keyof typeof shapeMethods] ?? shapeMethods.rect;
    type Like = Parameters<typeof methods.getRelativePointLocation>[1];
    const element = {
      x,
      y,
      w,
      h,
      xywh,
      rotate,
      getRelativePointLocation: (point: [number, number]) =>
        methods.getRelativePointLocation(point, element as unknown as Like),
      getLineIntersections: (start: [number, number], end: [number, number]) =>
        methods.getLineIntersections(start, end, element as unknown as Like),
      getNearestPoint: (point: [number, number]) =>
        methods.getNearestPoint(point, element as unknown as Like),
    };
    return element;
  },
  /**
   * The size the editor gives a text. With `wrap`, lines break at `width` and
   * only the height follows the text. Otherwise `width` is just a maximum.
   */
  measure(text: Y.Text, font: Font, width: number, wrap: boolean) {
    const { w, h } = normalizeTextBound(
      {
        yText: text,
        fontFamily: font.fontFamily as FontFamily,
        fontSize: font.fontSize,
        fontStyle: font.fontStyle as FontStyle,
        fontWeight: font.fontWeight as FontWeight,
        hasMaxWidth: true,
        maxWidth: width,
      },
      new Bound(0, 0, width, 1),
      wrap
    );
    return { w: Math.max(1, w), h: Math.max(1, h) };
  },
  /**
   * Place and style the nodes of a mind map now. The editor does so only after
   * the transaction, too late for the same Undo step, and then finds nothing
   * left to change.
   */
  layoutMindmap(map: object, [x, y]: readonly number[]) {
    const model = map as MindmapElementModel;
    model.buildTree();
    if (!model.tree?.element) {
      return;
    }
    // If one person deletes a node while another moves it, its entry stays
    // without a shape. The layout of the editor stops at such a node.
    const nodes = [...model.nodeMap.values()].filter(node => !!node.element);
    for (const list of [
      ...nodes.map(node => node.children),
      model.tree.left,
      model.tree.right,
    ]) {
      list?.splice(0, list.length, ...list.filter(node => !!node.element));
    }
    handleLayout(model, model.tree, true, model.layoutType);
    const boxes = nodes.map(({ element }) => Bound.deserialize(element.xywh));
    const left = Math.min(...boxes.map(box => box.x));
    const top = Math.min(...boxes.map(box => box.y));
    for (const { element } of nodes) {
      const box = Bound.deserialize(element.xywh);
      const moved = new Bound(box.x + x - left, box.y + y - top, box.w, box.h);
      if (moved.serialize() !== element.xywh) {
        element.xywh = moved.serialize();
      }
    }
  },
  orderAfter: (previous: string | null, next: string | null = null): string =>
    generateKeyBetweenV2(previous, next),
};

export type CanvasTools = typeof canvasTools;
