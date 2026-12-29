import { z } from 'zod';

import { canvasOperations } from './ai-canvas';
import { AIError } from './ai-error';
import { copyAIJson } from './ai-schema';

const id = z.string().min(1).max(256);

export const textEdit = z
  .object({
    type: z.literal('text.replace'),
    blockId: id,
    start: z.number().int().min(0),
    expected: z.string().max(16_384),
    replacement: z.string().max(16_384),
  })
  .strict();

/** A block as the plugin read it, or the fields of it that matter. */
const expected = z
  .object({
    flavour: z.string().optional(),
    text: z.string().optional(),
    props: z.record(z.unknown()).optional(),
    children: z.array(z.string()).optional(),
  })
  .refine(
    value => Object.values(value).some(item => item !== undefined),
    'Expected at least one of flavour, text, props and children'
  );
export type ExpectedBlock = z.infer<typeof expected>;

const place = z.union([
  z.object({ before: id }).strict(),
  z.object({ after: id }).strict(),
  z.object({ parent: id }).strict(),
]);
export type Place = z.infer<typeof place>;

// `newBlocks`, `changedProps` and `metaPatch` check what is unknown here.
const blockOperations = [
  z
    .object({
      type: z.literal('block.insert'),
      at: place.optional(),
      blocks: z.array(z.unknown()).min(1).max(100),
    })
    .strict(),
  z
    .object({
      type: z.literal('block.update'),
      blockId: id,
      expected,
      patch: z.record(z.unknown()),
    })
    .strict(),
  z
    .object({
      type: z.literal('block.move'),
      blockId: id,
      expected,
      to: place,
    })
    .strict(),
  z
    .object({
      type: z.literal('block.delete'),
      blockId: id,
      expected,
      recursive: z.boolean().optional(),
    })
    .strict(),
] as const;

const metaEdit = z
  .object({
    type: z.literal('doc.meta'),
    expected: z.record(z.unknown()),
    patch: z.record(z.unknown()),
  })
  .strict();

const operation = z.discriminatedUnion('type', [
  textEdit,
  ...blockOperations,
  metaEdit,
  ...canvasOperations,
]);
export type AIEditOperation = z.infer<typeof operation>;
export type OperationOf<T extends AIEditOperation['type']> = Extract<
  AIEditOperation,
  { type: T }
>;

const summary = z.string().trim().min(1).max(400);
const details = z
  .array(
    z
      .object({
        label: z.string().trim().min(1).max(100),
        value: z.string().max(4000),
      })
      .strict()
  )
  .max(32);

/** For the chat, whose answers are smaller, and for the code of a plugin. */
export const planLimits = {
  chat: {
    documents: 8,
    operations: 32,
    planBytes: 65_536,
    previewBytes: 60_000,
  },
  plugin: {
    documents: 50,
    operations: 500,
    planBytes: 524_288,
    previewBytes: 1_048_576,
  },
} as const;
export type PlanLimits = (typeof planLimits)[keyof typeof planLimits];

export type AIReviewPlan = {
  summary: string;
  documents: { docId: string; operations: AIEditOperation[] }[];
  /** What the user reads about something that the plugin does itself. */
  details?: z.infer<typeof details>;
};

function check<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown) {
  const result = schema.safeParse(value);
  if (result.success) {
    return result.data;
  }
  // The path names a place. Messages of zod can quote what is there.
  const [issue] = result.error.issues;
  throw new AIError('invalid_request', issue && `At ${issue.path.join('.')}.`);
}

const documentPlan = z.object({ docId: id, operations: z.array(operation) });
const plan = z
  .object({
    summary,
    documents: z.array(documentPlan.strict()).max(1000).default([]),
    details: details.optional(),
  })
  .strict();
const focusedPlan = z
  .object({ summary, operations: z.array(operation) })
  .strict();

const isObject = (value: unknown): value is object =>
  !!value && typeof value === 'object';

/**
 * Checks the form of a plan. `focused` is the note that a plan of a tool is
 * about if it has `operations` of its own, and not `documents`.
 */
export function parsePlan(
  input: unknown,
  limits: PlanLimits,
  focused?: string
): AIReviewPlan {
  const value = copyAIJson(input, limits.planBytes);
  let checked: AIReviewPlan;
  if (focused !== undefined && isObject(value) && 'operations' in value) {
    const { summary, operations } = check(focusedPlan, value);
    checked = { summary, documents: [{ docId: focused, operations }] };
  } else {
    checked = check(plan, value);
  }
  const { documents } = checked;
  if (
    documents.some(({ operations }) => !operations.length) ||
    (!documents.length && (focused !== undefined || !checked.details))
  ) {
    throw new AIError('invalid_request', 'The plan has no operations.');
  }
  if (new Set(documents.map(({ docId }) => docId)).size < documents.length) {
    throw new AIError(
      'invalid_request',
      'A document is named twice. Put its operations together.'
    );
  }
  const count = documents.flatMap(({ operations }) => operations).length;
  if (documents.length > limits.documents || count > limits.operations) {
    // The first plans had a limit for the length of the list alone.
    throw new AIError(
      focused === undefined ? 'limit_exceeded' : 'invalid_request',
      `A plan has at most ${limits.documents} documents and ${limits.operations} operations.`
    );
  }
  return checked;
}

/** What a tool with `propose-action` returns. */
export const parseAction = (input: unknown): AIReviewPlan => ({
  documents: [],
  ...check(
    z.object({ summary, details }).strict(),
    copyAIJson(input, planLimits.chat.planBytes)
  ),
});
