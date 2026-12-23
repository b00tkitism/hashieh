import { ConnectorPathGenerator } from '@blocksuite/affine/gfx/connector';
import { Bound } from '@blocksuite/affine/global/gfx';
import { shapeMethods } from '@blocksuite/affine/model';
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
  // The route a connector will take. The editor works it out only after the
  // transaction, too late to choose a frame in the same Undo step.
  connectorBox(edge: Edge, element: (id: string) => unknown): Box {
    const connector = { ...edge, xywh: '[0,0,0,0]' };
    ConnectorPathGenerator.updatePath(
      connector as unknown as Parameters<
        typeof ConnectorPathGenerator.updatePath
      >[0],
      null,
      id => element(id) as GfxModel | null
    );
    const { x, y, w, h } = Bound.deserialize(connector.xywh as '[0,0,0,0]');
    return { x, y, w, h };
  },
  // Stands in for a shape that has data but no model yet. It answers only what
  // connectorBox asks about an endpoint with a fixed position.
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
