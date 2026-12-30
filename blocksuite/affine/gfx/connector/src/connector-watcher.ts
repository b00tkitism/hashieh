import {
  type SurfaceBlockModel,
  SurfaceGroupLikeModel,
  type SurfaceMiddleware,
  surfaceMiddlewareExtension,
} from '@blocksuite/affine-block-surface';
import type { ConnectorElementModel } from '@blocksuite/affine-model';
import { Bound, isUnplacedBound } from '@blocksuite/global/gfx';
import { getGfxBlockById, type GfxModel } from '@blocksuite/std/gfx';

import { ConnectorPathGenerator } from './connector-manager';

const maxVisits = 10;

export const connectorWatcher: SurfaceMiddleware = (
  surface: SurfaceBlockModel
) => {
  const elementGetter = (id: string) =>
    (surface.getElementById(id) ??
      getGfxBlockById(surface.store, id)) as GfxModel;
  // While a note opens, a group of blocks has no size: they come after it. Its
  // connectors are routed once it gets one.
  const hasPlacedElement = (id: string) => {
    const element = elementGetter(id);
    return (
      !!element &&
      !(
        element instanceof SurfaceGroupLikeModel &&
        isUnplacedBound(Bound.deserialize(element.xywh))
      )
    );
  };
  const updateConnectorPath = (connector: ConnectorElementModel) => {
    if (
      ((connector.source?.id && hasPlacedElement(connector.source.id)) ||
        (!connector.source?.id && connector.source?.position)) &&
      ((connector.target?.id && hasPlacedElement(connector.target.id)) ||
        (!connector.target?.id && connector.target?.position))
    ) {
      ConnectorPathGenerator.updatePath(connector, null, elementGetter);
    }
  };
  const pendingList = new Set<ConnectorElementModel>();
  // While connectors are routed: the group around each element, and how many
  // pending connectors each group contains. Searching the groups for each
  // connector would take far too long on a large canvas.
  let holders: Map<string, string> | undefined;
  const unsettled = new Map<string, number>();
  const count = (id: string, change: 1 | -1) => {
    const seen = new Set<string>();
    let group = holders?.get(id);
    while (group && !seen.has(group)) {
      seen.add(group);
      unsettled.set(group, (unsettled.get(group) ?? 0) + change);
      group = holders?.get(group);
    }
  };
  const addPending = (connector: ConnectorElementModel) => {
    if (!pendingList.has(connector)) {
      pendingList.add(connector);
      count(connector.id, 1);
    }
  };
  const removePending = (connector: ConnectorElementModel) => {
    if (pendingList.delete(connector)) {
      count(connector.id, -1);
    }
  };
  const endsAtUnsettledGroup = ({ source, target }: ConnectorElementModel) =>
    [source, target].some(end => {
      if (
        !end?.id ||
        !(surface.getElementById(end.id) instanceof SurfaceGroupLikeModel)
      ) {
        return false;
      }
      if (!holders) {
        holders = new Map();
        for (const group of surface.elementModels) {
          if (group instanceof SurfaceGroupLikeModel) {
            for (const child of group.childIds) {
              holders.set(child, group.id);
            }
          }
        }
        pendingList.forEach(({ id }) => count(id, 1));
      }
      return !!unsettled.get(end.id);
    });
  let pendingFlag = false;
  const updatePending = () => {
    pendingFlag = true;
    // A new route can resize the group around the connector. What ends at that
    // group is routed after it, and again if the group still changes. The limit
    // is for a connector that ends at its own group.
    const visits = new Map<ConnectorElementModel, number>();
    pendingList.forEach(connector => {
      removePending(connector);
      const visit = (visits.get(connector) ?? 0) + 1;
      if (visit > maxVisits) return;
      visits.set(connector, visit);
      if (visit < maxVisits / 2 && endsAtUnsettledGroup(connector)) {
        addPending(connector);
      } else {
        try {
          updateConnectorPath(connector);
        } catch (error) {
          // The others must still be routed, now and later.
          console.error(error);
        }
      }
    });
    holders = undefined;
    unsettled.clear();
    pendingFlag = false;
  };
  const addToUpdateList = (connector: ConnectorElementModel) => {
    addPending(connector);

    if (!pendingFlag) {
      pendingFlag = true;
      queueMicrotask(updatePending);
    }
  };

  const disposables = [
    surface.elementAdded.subscribe(({ id }) => {
      const element = elementGetter(id);

      if (!element) return;

      if ('type' in element && element.type === 'connector') {
        addToUpdateList(element as ConnectorElementModel);
      } else {
        surface.getConnectors(id).forEach(addToUpdateList);
      }
    }),
    surface.elementUpdated.subscribe(({ id, props }) => {
      const element = elementGetter(id);

      if (props['xywh'] || props['rotate']) {
        surface.getConnectors(id).forEach(addToUpdateList);
      }

      if (
        'type' in element &&
        element.type === 'connector' &&
        (props['mode'] !== undefined || props['target'] || props['source'])
      ) {
        addToUpdateList(element as ConnectorElementModel);
      }
    }),
    surface.store.slots.blockUpdated.subscribe(payload => {
      if (
        payload.type === 'add' ||
        (payload.type === 'update' && payload.props.key === 'xywh')
      ) {
        surface.getConnectors(payload.id).forEach(addToUpdateList);
      }
    }),
  ];

  surface
    .getElementsByType('connector')
    .forEach(connector => pendingList.add(connector as ConnectorElementModel));
  updatePending();

  return () => {
    pendingFlag = false;
    pendingList.clear();
    disposables.forEach(d => d.unsubscribe());
  };
};

export const connectorWatcherExtension = surfaceMiddlewareExtension(
  'connector-watcher',
  connectorWatcher
);
