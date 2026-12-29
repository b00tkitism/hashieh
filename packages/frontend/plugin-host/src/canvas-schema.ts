import { z } from 'zod';

// The public values of canvas elements. `types/canvas.d.ts` in the SDK
// describes them for plugin authors.

const coordinate = z.number().finite();
const size = coordinate.positive();
export const bounds = z.tuple([coordinate, coordinate, size, size]);
const point = z.tuple([coordinate, coordinate]);
const label = z.string().max(16384);
const id = z.string().min(1);
export const ids = z.array(id);

const hex = '#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})';
const paint = z
  .string()
  .regex(
    new RegExp(
      `^(?:${hex}|rgba?\\([\\d\\s.,%/]+\\)|--[\\w-]+|transparent)$`,
      'i'
    )
  );
export const color = z.union([
  paint,
  z.object({ light: paint, dark: paint }).strict(),
]);
const line = {
  stroke: color.optional(),
  strokeWidth: coordinate.min(0).max(1000).optional(),
  strokeStyle: z.enum(['solid', 'dash', 'none']).optional(),
};
const writing = {
  color: color.optional(),
  fontSize: size.max(1000).optional(),
  textAlign: z.enum(['left', 'center', 'right']).optional(),
};
const fill = { fill: color.optional() };
export const styles = {
  shape: z
    .object({
      ...fill,
      ...line,
      ...writing,
      radius: coordinate.min(0).max(1000).optional(),
    })
    .strict(),
  connector: z.object({ ...line, ...writing }).strict(),
  text: z.object(writing).strict(),
  brush: z
    .object({ stroke: line.stroke, strokeWidth: line.strokeWidth })
    .strict(),
  frame: z.object(fill).strict(),
  note: z.object(fill).strict(),
};
export type Style = z.infer<typeof styles.shape>;

// The editor decides these. They are accepted, so that a value that was read
// can be sent back, and an update that would change one is refused.
const place = { locked: z.boolean().optional(), parent: id.optional() };
const turned = { rotate: coordinate.optional() };

const shape = z
  .object({
    kind: z.literal('shape'),
    shape: z.enum(['rect', 'ellipse', 'diamond', 'triangle']),
    bounds,
    text: label.optional(),
    filled: z.boolean().optional(),
    style: styles.shape.optional(),
    ...turned,
    ...place,
  })
  .strict();
const text = z
  .object({
    kind: z.literal('text'),
    bounds,
    text: label,
    style: styles.text.optional(),
    ...turned,
    ...place,
  })
  .strict();
const frame = z
  .object({
    kind: z.literal('frame'),
    bounds,
    title: label.optional(),
    children: ids.optional(),
    style: styles.frame.optional(),
    ...place,
  })
  .strict();
const relative = coordinate.min(0).max(1);
const vertex = z.union([
  z.object({ id, position: z.tuple([relative, relative]).optional() }).strict(),
  z.object({ at: point }).strict(),
]);
export const modes = ['straight', 'orthogonal', 'curve'] as const;
export const arrows = [
  'none',
  'arrow',
  'triangle',
  'circle',
  'diamond',
] as const;
const connector = z
  .object({
    kind: z.literal('connector'),
    source: vertex,
    target: vertex,
    mode: z.enum(modes).optional(),
    label: label.optional(),
    startArrow: z.enum(arrows).optional(),
    endArrow: z.enum(arrows).optional(),
    style: styles.connector.optional(),
    ...place,
  })
  .strict();
const group = z
  .object({
    kind: z.literal('group'),
    children: ids.min(1),
    title: label.optional(),
    bounds: bounds.optional(),
    ...place,
  })
  .strict();
const pen = z.union([
  point,
  z.tuple([coordinate, coordinate, z.number().min(0).max(1)]),
]);
const brush = z
  .object({
    kind: z.literal('brush'),
    points: z.array(pen).min(1).max(100_000),
    bounds: bounds.optional(),
    style: styles.brush.optional(),
    ...turned,
    ...place,
  })
  .strict();
const highlighter = brush.extend({ kind: z.literal('highlighter') });
const clean = (value: string) => !/[\0\ud800-\udfff]/u.test(value);
const edgelessText = z
  .object({
    kind: z.literal('edgeless-text'),
    bounds,
    text: label
      .refine(value => clean(value) && value.split('\n').length <= 256)
      .optional(),
    latex: z
      .string()
      .min(1)
      .max(10000)
      .refine(value => !!value.trim() && clean(value))
      .optional(),
    children: ids.optional(),
    wrap: z.boolean().optional(),
    style: z
      .object({ color: writing.color, textAlign: writing.textAlign })
      .strict()
      .optional(),
    ...turned,
    ...place,
  })
  .strict();
export const embedFlavour = z.enum([
  'affine:bookmark',
  'affine:embed-linked-doc',
  'affine:embed-synced-doc',
  'affine:embed-github',
  'affine:embed-youtube',
  'affine:embed-figma',
  'affine:embed-loom',
  'affine:embed-iframe',
  'affine:embed-html',
]);
// Only placement is synchronous. Reading or changing a source goes through
// the same fresh access checks and host review as a native page embed.
const embed = z
  .object({
    kind: z.literal('embed'),
    flavour: embedFlavour,
    bounds,
    ...turned,
    ...place,
  })
  .strict();
const attachment = z
  .object({
    kind: z.literal('attachment'),
    bounds,
    sourceId: id.max(512).refine(clean),
    name: id
      .max(1000)
      .refine(
        value =>
          !!value.trim() &&
          clean(value) &&
          !/[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)
      ),
    caption: z.string().max(10000).refine(clean).optional(),
    size: z.number().int().nonnegative().safe().optional(),
    mime: id.max(256).refine(clean).optional(),
    ...turned,
    ...place,
  })
  .strict();
export const attachmentInfo = attachment.pick({
  sourceId: true,
  name: true,
  caption: true,
  size: true,
  mime: true,
});
export type MapNode = { id?: string; text: string; children?: MapNode[] };
const mapNode: z.ZodType<MapNode> = z.lazy(() =>
  z
    .object({
      id: id.optional(),
      text: label,
      children: z.array(mapNode).optional(),
    })
    .strict()
);
export const layouts = ['right', 'left', 'balance'] as const;
const mindmap = z
  .object({
    kind: z.literal('mindmap'),
    bounds,
    root: mapNode,
    layout: z.enum(layouts).optional(),
    theme: z.number().int().min(1).max(4).optional(),
    ...place,
  })
  .strict();
const note = z
  .object({
    kind: z.literal('note'),
    bounds,
    text: label.optional(),
    children: ids.optional(),
    style: styles.note.optional(),
    ...place,
  })
  .strict();
const property = z.union([z.string(), z.boolean(), z.number().finite()]);
const custom = z
  .object({
    kind: z.literal('custom'),
    flavour: id,
    /** The plugin's block, for the methods of DocHandle. */
    block: id.optional(),
    props: z.record(property),
    text: z.string(),
    bounds,
    ...place,
  })
  .strict();
const unsupported = z
  .object({
    kind: z.literal('unsupported'),
    type: id,
    bounds: bounds.optional(),
    ...turned,
    ...place,
  })
  .strict();

export const schema = z.discriminatedUnion('kind', [
  shape,
  text,
  frame,
  connector,
  group,
  brush,
  highlighter,
  edgelessText,
  embed,
  attachment,
  mindmap,
  note,
  custom,
  unsupported,
]);
export type CanvasElement = z.infer<typeof schema>;
export type Kind = CanvasElement['kind'];
export type Of<K extends Kind> = Extract<CanvasElement, { kind: K }>;
export type Vertex = z.infer<typeof vertex>;
export type Bounds = z.infer<typeof bounds>;

const keep = { kind: true } as const;
export const patchSchema = z.discriminatedUnion('kind', [
  shape.partial().required(keep),
  text.partial().required(keep),
  frame
    .extend({ moveContents: z.boolean().optional() })
    .partial()
    .required(keep),
  connector.partial().required(keep),
  group.partial().required(keep),
  brush.partial().required(keep),
  highlighter.partial().required(keep),
  edgelessText.partial().required(keep),
  embed.partial().required(keep),
  attachment.partial().required(keep),
  mindmap.partial().required(keep),
  note.partial().required(keep),
  custom
    .extend({ props: z.record(property.optional()) })
    .partial()
    .required(keep),
  unsupported.partial().required(keep),
]);
export type Patch = z.infer<typeof patchSchema>;
export type PatchOf<K extends Kind> = Extract<Patch, { kind: K }>;

export const removal = z
  .object({
    connectors: z.enum(['reject', 'remove']).optional(),
    contents: z.enum(['keep', 'remove']).optional(),
  })
  .strict();
export type Removal = z.infer<typeof removal>;

export const kinds = [
  'shape',
  'text',
  'frame',
  'connector',
  'group',
  'brush',
  'highlighter',
  'edgeless-text',
  'embed',
  'attachment',
  'mindmap',
  'note',
  'custom',
  'unsupported',
] as const satisfies readonly Kind[];
export const querySchema = z
  .object({
    bounds: z
      .tuple([coordinate, coordinate, coordinate.min(0), coordinate.min(0)])
      .optional(),
    point: point.optional(),
    kinds: z.array(z.enum(kinds)).optional(),
    limit: z.number().int().positive().optional(),
  })
  .strict();
export type Query = z.infer<typeof querySchema>;

export const arrangement = z
  .object({
    order: z.enum(['front', 'back', 'forward', 'backward']).optional(),
    group: z.boolean().optional(),
    locked: z.boolean().optional(),
  })
  .strict();
export type Arrangement = z.infer<typeof arrangement>;

export const renderSchema = z
  .object({
    ids: z.array(z.string()).min(1).max(128).optional(),
    bounds: bounds.optional(),
    format: z.enum(['png', 'svg', 'pdf']).optional(),
    scale: z.number().positive().max(16).optional(),
    background: z.string().min(1).max(200).optional(),
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();
export const presentSchema = z
  .object({
    frames: ids.optional(),
    start: id.optional(),
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();
export type PresentOptions = z.infer<typeof presentSchema>;
export type RenderOptions = z.input<typeof renderSchema>;
