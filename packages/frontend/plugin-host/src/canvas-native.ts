import { ConnectorPathGenerator } from '@blocksuite/affine/gfx/connector';
import { Bound, type PointLocation, Vec } from '@blocksuite/affine/global/gfx';
import { ConnectorElementModel, shapeMethods } from '@blocksuite/affine/model';
import {
  generateKeyBetweenV2,
  type GfxModel,
} from '@blocksuite/affine/std/gfx';

export type Box = { x: number; y: number; w: number; h: number };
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
  // Stands in for a shape that has data but no model yet. It answers only what
  // route asks about an endpoint with a fixed position.
  shape(type: string, xywh: string) {
    const methods = shapeMethods[type as keyof typeof shapeMethods];
    const element = {
      xywh,
      rotate: 0,
      getRelativePointLocation: (point: [number, number]) =>
        methods.getRelativePointLocation(
          point,
          element as unknown as Parameters<
            typeof methods.getRelativePointLocation
          >[1]
        ),
    };
    return element;
  },
  orderAfter: (previous: string | null, next: string | null = null): string =>
    generateKeyBetweenV2(previous, next),
};

export type CanvasTools = typeof canvasTools;
