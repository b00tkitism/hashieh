import { I18n } from '@affine/i18n';

import type { AICanvasPreview } from './ai-canvas';

type Point = [number, number];
type Shape = AICanvasPreview['shapes'][number];

function point(shape: Shape, position: Point): Point {
  const [left, top, width, height] = shape.bounds;
  const centerX = left + width / 2;
  const centerY = top + height / 2;
  const offsetX = width * (position[0] - 0.5);
  const offsetY = height * (position[1] - 0.5);
  const angle = (shape.rotate * Math.PI) / 180;
  return [
    centerX + offsetX * Math.cos(angle) - offsetY * Math.sin(angle),
    centerY + offsetX * Math.sin(angle) + offsetY * Math.cos(angle),
  ];
}

export function diagramPreview(diagram: AICanvasPreview) {
  const figure = document.createElement('figure');
  figure.style.marginInline = '0';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', I18n['com.affine.plugins.ai.diagram']());
  svg.style.width = '100%';
  svg.style.height = '280px';
  svg.style.border = '1px solid var(--ext-line)';
  const element = <Key extends keyof SVGElementTagNameMap>(
    tag: Key,
    attributes: Record<string, string | number>
  ) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes))
      node.setAttribute(key, String(value));
    return node;
  };
  const corners = diagram.shapes.flatMap(shape =>
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ].map(position => point(shape, position as Point))
  );
  const left = Math.min(...corners.map(value => value[0]));
  const top = Math.min(...corners.map(value => value[1]));
  const right = Math.max(...corners.map(value => value[0]));
  const bottom = Math.max(...corners.map(value => value[1]));
  svg.setAttribute(
    'viewBox',
    `${left - 40} ${top - 40} ${Math.max(1, right - left) + 80} ${Math.max(1, bottom - top) + 80}`
  );
  const markerId = `proposal-arrow-${crypto.randomUUID()}`;
  const definitions = element('defs', {});
  const marker = element('marker', {
    id: markerId,
    viewBox: '0 0 10 10',
    refX: 9,
    refY: 5,
    markerWidth: 7,
    markerHeight: 7,
    orient: 'auto-start-reverse',
  });
  marker.append(
    element('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'currentColor' })
  );
  definitions.append(marker);
  svg.append(definitions);
  const shapes = new Map(diagram.shapes.map(shape => [shape.id, shape]));
  for (const connection of diagram.connectors) {
    const source = shapes.get(connection.source);
    const target = shapes.get(connection.target);
    if (!source || !target) continue;
    const start = point(source, connection.sourcePosition);
    const end = point(target, connection.targetPosition);
    const middle = (start[0] + end[0]) / 2;
    const path =
      connection.mode === 'curve'
        ? `M ${start.join(' ')} C ${middle} ${start[1]} ${middle} ${end[1]} ${end.join(' ')}`
        : connection.mode === 'orthogonal'
          ? `M ${start.join(' ')} L ${middle} ${start[1]} L ${middle} ${end[1]} L ${end.join(' ')}`
          : `M ${start.join(' ')} L ${end.join(' ')}`;
    svg.append(
      element('path', {
        d: path,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': 2,
        'marker-end': `url(#${markerId})`,
      })
    );
  }
  for (const shape of diagram.shapes) {
    const [left, top, width, height] = shape.bounds;
    const group = element('g', {
      transform: `rotate(${shape.rotate} ${left + width / 2} ${top + height / 2})`,
    });
    const style = {
      fill: shape.filled
        ? 'var(--ext-hover, #8882)'
        : 'var(--ext-surface, white)',
      stroke: 'currentColor',
      'stroke-width': 2,
      'stroke-dasharray': shape.existing ? '6 4' : 'none',
    };
    const outline =
      shape.shape === 'ellipse'
        ? element('ellipse', {
            ...style,
            cx: left + width / 2,
            cy: top + height / 2,
            rx: width / 2,
            ry: height / 2,
          })
        : shape.shape === 'diamond'
          ? element('polygon', {
              ...style,
              points: `${left + width / 2},${top} ${left + width},${top + height / 2} ${left + width / 2},${top + height} ${left},${top + height / 2}`,
            })
          : shape.shape === 'triangle'
            ? element('polygon', {
                ...style,
                points: `${left + width / 2},${top} ${left + width},${top + height} ${left},${top + height}`,
              })
            : element('rect', { ...style, x: left, y: top, width, height });
    const label = element('text', {
      x: left + width / 2,
      y: top + height / 2,
      fill: 'currentColor',
      'text-anchor': 'middle',
      'dominant-baseline': 'middle',
      'font-size': Math.max(8, Math.min(20, height / 4)),
    });
    const text = Array.from(shape.text);
    label.textContent =
      text.length > 40 ? `${text.slice(0, 40).join('')}…` : shape.text;
    const title = element('title', {});
    title.textContent = `${shape.id}: ${shape.text}`;
    group.append(title, outline, label);
    svg.append(group);
  }
  const caption = document.createElement('figcaption');
  caption.textContent = I18n['com.affine.plugins.ai.diagram-note']();
  figure.append(svg, caption);
  return figure;
}
