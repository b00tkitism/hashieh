type State = {
  matrix: DOMMatrix;
  clip: string;
  dash: number[];
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  lineDashOffset: number;
  globalAlpha: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  shadowBlur: number;
  shadowColor: string;
  shadowOffsetX: number;
  shadowOffsetY: number;
};

const escaped: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};
export const escapeXML = (text: string) =>
  text
    // XML has no way to write these.
    // oxlint-disable-next-line no-control-regex
    .replace(/[\0-\x08\v\f\x0E-\x1F\uFFFE\uFFFF]/g, '')
    .replace(/[&<>"]/g, char => escaped[char]);
const number = (value: number) => String(Math.round(value * 1000) / 1000);
const list = (...values: number[]) => values.map(number).join(' ');

/**
 * Stands in for the 2D context of a canvas and writes SVG, so that the editor's
 * own renderers draw it. It has what those use.
 */
export class SVGRecorder {
  readonly parts: string[] = [];
  readonly defs: string[] = [];
  /** The path of the only `Path2D` that the element uses. Those cannot be read. */
  outline = '';
  readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private readonly stack: State[] = [];
  private state: State = {
    matrix: new DOMMatrix(),
    clip: '',
    dash: [],
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    lineDashOffset: 0,
    globalAlpha: 1,
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    shadowBlur: 0,
    shadowColor: 'transparent',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
  };
  private path: string[] = [];
  private at: [number, number] = [0, 0];

  constructor() {
    this.canvas = document.createElement('canvas');
    const context = this.canvas.getContext('2d');
    if (!context) {
      throw new Error('No 2D canvas');
    }
    this.context = context;
    // Rough shapes ask the canvas for its context.
    this.canvas.getContext = (() => this) as never;
  }

  save() {
    this.stack.push({ ...this.state });
  }
  restore() {
    this.state = this.stack.pop() ?? this.state;
  }
  setTransform(matrix: DOMMatrix) {
    this.state.matrix = DOMMatrix.fromMatrix(matrix);
  }
  getTransform() {
    return DOMMatrix.fromMatrix(this.state.matrix);
  }
  translate(x: number, y: number) {
    this.state.matrix = this.state.matrix.translate(x, y);
  }
  setLineDash(dash: number[]) {
    this.state.dash = [...dash];
  }

  beginPath() {
    this.path = [];
  }
  private to(command: string, x: number, y: number) {
    this.path.push(command);
    this.at = [x, y];
  }
  moveTo(x: number, y: number) {
    this.to(`M${list(x, y)}`, x, y);
  }
  lineTo(x: number, y: number) {
    this.to(`${this.path.length ? 'L' : 'M'}${list(x, y)}`, x, y);
  }
  bezierCurveTo(...points: [number, number, number, number, number, number]) {
    this.to(`C${list(...points)}`, points[4], points[5]);
  }
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number) {
    const [x0, y0] = this.at;
    const from = Math.atan2(y0 - y1, x0 - x1);
    const to = Math.atan2(y2 - y1, x2 - x1);
    const half = Math.abs(
      Math.atan2(Math.sin(to - from), Math.cos(to - from)) / 2
    );
    const length = radius / Math.tan(half);
    if (!radius || !Number.isFinite(length) || Math.sin(half * 2) < 1e-6) {
      this.lineTo(x1, y1);
      return;
    }
    this.lineTo(x1 + length * Math.cos(from), y1 + length * Math.sin(from));
    const x = x1 + length * Math.cos(to);
    const y = y1 + length * Math.sin(to);
    const sweep = (x1 - x0) * (y2 - y1) - (y1 - y0) * (x2 - x1) > 0 ? 1 : 0;
    this.to(`A${list(radius, radius)} 0 0 ${sweep} ${list(x, y)}`, x, y);
  }
  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
    counter = false
  ) {
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const point = (angle: number): [number, number] => {
      const [px, py] = [rx * Math.cos(angle), ry * Math.sin(angle)];
      return [x + px * cos - py * sin, y + px * sin + py * cos];
    };
    const turn = Math.PI * 2;
    let sweep = end - start;
    if (Math.abs(sweep) >= turn) {
      sweep = counter ? -turn : turn;
    } else if (counter ? sweep > 0 : sweep < 0) {
      sweep += counter ? -turn : turn;
    }
    this.lineTo(...point(start));
    // Two halves, since an arc cannot return to its start.
    for (const angle of [start + sweep / 2, start + sweep]) {
      const [px, py] = point(angle);
      this.to(
        `A${list(rx, ry, (rotation * 180) / Math.PI)} 0 ${sweep > 0 ? 1 : 0} ${list(px, py)}`,
        px,
        py
      );
    }
  }
  arc(
    x: number,
    y: number,
    radius: number,
    start: number,
    end: number,
    counter = false
  ) {
    this.ellipse(x, y, radius, radius, 0, start, end, counter);
  }
  rect(x: number, y: number, w: number, h: number) {
    this.moveTo(x, y);
    this.path.push(`h${number(w)}v${number(h)}h${number(-w)}z`);
  }
  roundRect(
    x: number,
    y: number,
    w: number,
    h: number,
    radii: number | number[] = 0
  ) {
    const all = [radii].flat();
    const [a, b = a, c = a, d = b] = all;
    this.moveTo(x + a, y);
    this.arcTo(x + w, y, x + w, y + h, b);
    this.arcTo(x + w, y + h, x, y + h, c);
    this.arcTo(x, y + h, x, y, d);
    this.arcTo(x, y, x + w, y, a);
    this.closePath();
  }
  closePath() {
    this.path.push('z');
  }

  private place(attributes: string) {
    const { matrix, clip, globalAlpha, shadowBlur, shadowColor } = this.state;
    const { a, b, c, d, e, f } = matrix;
    let filter = '';
    if (shadowBlur && shadowColor !== 'transparent') {
      const { shadowOffsetX: x, shadowOffsetY: y } = this.state;
      const id = `s${this.defs.length}`;
      this.defs.push(
        `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="${number(x)}" dy="${number(y)}" stdDeviation="${number(shadowBlur / 2)}" flood-color="${escapeXML(shadowColor)}"/></filter>`
      );
      filter = ` filter="url(#${id})"`;
    }
    return `transform="matrix(${[a, b, c, d, e, f].map(number).join(' ')})"${
      globalAlpha === 1 ? '' : ` opacity="${number(globalAlpha)}"`
    }${clip}${filter} ${attributes}`;
  }
  fill(path?: Path2D | string, rule?: string) {
    const d = path instanceof Path2D ? this.outline : this.path.join('');
    const evenOdd = path === 'evenodd' || rule === 'evenodd';
    this.parts.push(
      `<path ${this.place(`d="${d}" fill="${escapeXML(this.state.fillStyle)}"${evenOdd ? ' fill-rule="evenodd"' : ''}`)}/>`
    );
  }
  stroke() {
    const { strokeStyle, lineWidth, lineCap, lineJoin } = this.state;
    const { dash, lineDashOffset } = this.state;
    this.parts.push(
      `<path ${this.place(
        `d="${this.path.join('')}" fill="none" stroke="${escapeXML(strokeStyle)}" stroke-width="${number(lineWidth)}" stroke-linecap="${lineCap}" stroke-linejoin="${lineJoin}"${
          dash.length
            ? ` stroke-dasharray="${list(...dash)}" stroke-dashoffset="${number(lineDashOffset)}"`
            : ''
        }`
      )}/>`
    );
  }
  private boxed(draw: () => void, rect: [number, number, number, number]) {
    const { path, at } = this;
    this.path = [];
    this.rect(...rect);
    draw();
    this.path = path;
    this.at = at;
  }
  fillRect(...rect: [number, number, number, number]) {
    this.boxed(() => this.fill(), rect);
  }
  strokeRect(...rect: [number, number, number, number]) {
    this.boxed(() => this.stroke(), rect);
  }
  clearRect() {}
  /** Only with a `Path2D`, as the hole around the label of a connector. */
  clip() {
    const id = `c${this.defs.length}`;
    this.defs.push(
      `<clipPath id="${id}"><path clip-rule="evenodd" d="${this.outline}"/></clipPath>`
    );
    // It applies in the space of the paths that have it, which for the line of
    // a connector is the current one.
    this.state.clip = ` clip-path="url(#${id})"`;
  }
  measureText(text: string) {
    this.context.font = this.state.font;
    return this.context.measureText(text);
  }
  fillText(text: string, x: number, y: number) {
    if (!text) {
      return;
    }
    const { font, fillStyle, textAlign, textBaseline } = this.state;
    const { context } = this;
    context.font = font;
    const rtl = this.canvas.dir === 'rtl';
    const anchor =
      textAlign === 'center'
        ? 'middle'
        : (textAlign === 'right' && !rtl) ||
            (textAlign === 'left' && rtl) ||
            textAlign === 'end'
          ? 'end'
          : 'start';
    // Readers of SVG disagree about baselines, so move the text instead.
    let shift = 0;
    if (textBaseline !== 'alphabetic') {
      context.textBaseline = 'alphabetic';
      const from = context.measureText('x').fontBoundingBoxAscent;
      context.textBaseline = textBaseline as CanvasTextBaseline;
      shift = from - context.measureText('x').fontBoundingBoxAscent;
    }
    this.parts.push(
      `<text ${this.place(
        `x="${number(x)}" y="${number(y + shift)}" fill="${escapeXML(fillStyle)}" text-anchor="${anchor}"${rtl ? ' direction="rtl"' : ''} xml:space="preserve" style="font:${escapeXML(font)}"`
      )}>${escapeXML(text)}</text>`
    );
  }
  /** A picture for what cannot be drawn as paths. */
  image(url: string, x: number, y: number, w: number, h: number) {
    this.parts.push(
      `<image x="${number(x)}" y="${number(y)}" width="${number(w)}" height="${number(h)}" preserveAspectRatio="none" href="${url}"/>`
    );
  }
}

// The styles are plain properties of a context.
for (const key of [
  'fillStyle',
  'strokeStyle',
  'lineWidth',
  'lineCap',
  'lineJoin',
  'lineDashOffset',
  'globalAlpha',
  'font',
  'textAlign',
  'textBaseline',
  'shadowBlur',
  'shadowColor',
  'shadowOffsetX',
  'shadowOffsetY',
]) {
  Object.defineProperty(SVGRecorder.prototype, key, {
    get(this: { state: Record<string, unknown> }) {
      return this.state[key];
    },
    set(this: { state: Record<string, unknown> }, value: unknown) {
      this.state[key] = value;
    },
  });
}
