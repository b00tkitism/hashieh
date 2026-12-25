import { I18n } from '@affine/i18n';

import type { AICanvasPreview } from './ai-canvas';
import { visible } from './ai-changes';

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

type Box = [left: number, top: number, right: number, bottom: number];

function boxOf(shape: Shape): Box {
  const corners = (
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ] as Point[]
  ).map(position => point(shape, position));
  const x = corners.map(value => value[0]);
  const y = corners.map(value => value[1]);
  return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
}

/** Which way an arrow leaves a shape at this point of its edge. */
function sideOf([left, top, right, bottom]: Box, [x, y]: Point): Point {
  const sides: [number, Point][] = [
    [right - x, [1, 0]],
    [x - left, [-1, 0]],
    [bottom - y, [0, 1]],
    [y - top, [0, -1]],
  ];
  return sides.reduce((best, side) => (side[0] < best[0] ? side : best))[1];
}

const isCrossed = ([left, top, right, bottom]: Box, a: Point, b: Point) =>
  Math.max(a[0], b[0]) > left + 1 &&
  Math.min(a[0], b[0]) < right - 1 &&
  Math.max(a[1], b[1]) > top + 1 &&
  Math.min(a[1], b[1]) < bottom - 1;

const GAP = 20;

/**
 * An arrow with right angles that leaves and enters where it is attached, and
 * goes around the shapes if it can, as the canvas draws it.
 */
export function orthogonalPath(
  source: Shape,
  target: Shape,
  start: Point,
  end: Point,
  boxes: Box[]
): Point[] {
  const [from, to] = [boxOf(source), boxOf(target)];
  const [out, into] = [sideOf(from, start), sideOf(to, end)];
  const ahead = (end[0] - start[0]) * out[0] + (end[1] - start[1]) * out[1];
  const isFacing = out[0] === -into[0] && out[1] === -into[1];
  const gap = isFacing && ahead > 0 ? Math.min(GAP, ahead / 2) : GAP;
  const move = ([x, y]: Point, [dx, dy]: Point): Point => [
    x + dx * gap,
    y + dy * gap,
  ];
  const [a, b] = [move(start, out), move(end, into)];
  // Between the two shapes, at either end, or around both.
  const lines = (axis: 0 | 1) => [
    (a[axis] + b[axis]) / 2,
    a[axis],
    b[axis],
    (from[axis + 2] + to[axis]) / 2,
    (to[axis + 2] + from[axis]) / 2,
    Math.min(from[axis], to[axis]) - GAP,
    Math.max(from[axis + 2], to[axis + 2]) + GAP,
  ];
  const paths = [
    ...lines(0).map((x): Point[] => [a, [x, a[1]], [x, b[1]], b]),
    ...lines(1).map((y): Point[] => [a, [a[0], y], [b[0], y], b]),
  ].map(path =>
    // Without points that repeat, or lie on a straight line.
    [start, ...path, end]
      .filter(
        (value, index, all) =>
          !index ||
          value[0] !== all[index - 1][0] ||
          value[1] !== all[index - 1][1]
      )
      .filter(
        (value, index, all) =>
          !all[index - 1] ||
          !all[index + 1] ||
          ![0, 1].some(
            axis =>
              all[index - 1][axis] === value[axis] &&
              all[index + 1][axis] === value[axis]
          )
      )
  );
  const cost = (path: Point[]) =>
    path.slice(1).reduce((sum, value, index) => {
      const last = path[index];
      const crossed = boxes.filter(box => isCrossed(box, last, value));
      return (
        sum +
        crossed.length * 100_000 +
        Math.abs(value[0] - last[0]) +
        Math.abs(value[1] - last[1]) +
        10
      );
    }, 0);
  return paths.reduce((best, path) => (cost(path) < cost(best) ? path : best));
}

/** Lines that fit into a shape. */
function linesOf(text: string, width: number, size: number) {
  const limit = Math.max(6, Math.floor(width / (size * 0.58)));
  const lines: string[] = [];
  for (const word of text.trim().split(/\s+/)) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length < limit) {
      lines[lines.length - 1] = `${last} ${word}`;
    } else {
      lines.push(word);
    }
  }
  const cut = lines
    .slice(0, 3)
    .map(line =>
      Array.from(line).length > limit
        ? `${Array.from(line).slice(0, limit).join('')}…`
        : line
    );
  if (lines.length > 3) {
    cut[2] = `${cut[2]}…`;
  }
  return cut;
}

export function diagramPreview(diagram: AICanvasPreview) {
  const figure = document.createElement('figure');
  figure.style.marginInline = '0';
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', I18n['com.affine.plugins.ai.diagram']());
  svg.style.width = '100%';
  svg.style.maxHeight = '280px';
  svg.style.boxSizing = 'border-box';
  svg.style.border = '1px solid var(--ext-line)';
  svg.style.borderRadius = '10px';
  const element = <Key extends keyof SVGElementTagNameMap>(
    tag: Key,
    attributes: Record<string, string | number>
  ) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes))
      node.setAttribute(key, String(value));
    return node;
  };
  const boxes = diagram.shapes.map(boxOf);
  const left = Math.min(...boxes.map(box => box[0]));
  const top = Math.min(...boxes.map(box => box[1]));
  const right = Math.max(...boxes.map(box => box[2]));
  const bottom = Math.max(...boxes.map(box => box[3]));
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
          ? `M ${orthogonalPath(source, target, start, end, boxes)
              .map(value => value.join(' '))
              .join(' L ')}`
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
      fill: 'var(--ext-surface, white)',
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
    const size = Math.max(8, Math.min(20, height / 4));
    const shown = visible(shape.text);
    const lines = linesOf(shown, width, size);
    const label = element('text', {
      fill: 'currentColor',
      'text-anchor': 'middle',
      'font-size': size,
    });
    for (const [index, text] of lines.entries()) {
      // Baselines, because browsers do not agree on the middle of a line.
      const line = element('tspan', {
        x: left + width / 2,
        y:
          top +
          height / 2 +
          ((index - (lines.length - 1) / 2) * 1.2 + 0.35) * size,
      });
      line.textContent = text;
      label.append(line);
    }
    const title = element('title', {});
    title.textContent = shown;
    group.append(title, outline);
    if (shape.filled) {
      // On top of a solid colour, so that no arrow behind it shows.
      const tint = outline.cloneNode() as typeof outline;
      tint.setAttribute('fill', 'var(--ext-hover, #8882)');
      group.append(tint);
    }
    group.append(label);
    svg.append(group);
  }
  figure.append(svg);
  if (diagram.shapes.some(({ existing }) => existing)) {
    const caption = document.createElement('figcaption');
    caption.textContent = I18n['com.affine.plugins.ai.diagram-note']();
    figure.append(caption);
  }
  return figure;
}
