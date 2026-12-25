import {
  AIPendingConflictError,
  type AIPendingFailure,
} from './ai-pending-errors';

/**
 * What is stored of a question that a person asked outside the chat. It is
 * `delivered` once the server has it and is asked for the answer, so from then
 * on only the server knows whether it arrived.
 */
export type AIQuestionStage = 'stored' | 'claimed' | 'delivered' | 'done';

/** Everything that can happen to a stored question. The rest is a conflict. */
export const AI_QUESTION_STEPS = {
  /** Its selection is ready. */
  amend: { stored: 'stored' },
  /** A chat sends it, perhaps after another one stopped on the way. */
  claim: { stored: 'claimed', claimed: 'claimed' },
  handOver: { claimed: 'delivered', delivered: 'delivered' },
  release: { claimed: 'stored' },
  /** The server took it back, so it is safe to send again. */
  withdraw: { delivered: 'stored' },
  /** The server has it in the chat. */
  accept: { delivered: 'done' },
  /** Its answer started. */
  acknowledge: { claimed: 'done', delivered: 'done' },
  discard: { stored: 'done', claimed: 'done', delivered: 'done' },
} as const satisfies Record<
  string,
  Partial<Record<AIQuestionStage, AIQuestionStage>>
>;

export type AIQuestionStep = keyof typeof AI_QUESTION_STEPS;

export function questionStage(question: {
  status?: string;
  attempt?: string;
  delivery?: unknown;
}): AIQuestionStage {
  if (question.status === 'acknowledged') return 'done';
  if (question.delivery) return 'delivered';
  return question.attempt ? 'claimed' : 'stored';
}

export function assertQuestionStep(
  question: Parameters<typeof questionStage>[0],
  step: AIQuestionStep
) {
  if (!(questionStage(question) in AI_QUESTION_STEPS[step]))
    throw new AIPendingConflictError();
}

export type AIQuestionFacts = {
  /** What this tab does with it. The chat can show it with its own Retry. */
  activity?: 'preparing' | 'waiting' | 'sending' | 'shown';
  /** Its picture, for example, takes long to prepare. */
  isSlow?: boolean;
  /** The chat that will send it still answers another question. */
  isBusy?: boolean;
  /** Another tab is doing something with it. */
  isElsewhere?: boolean;
  failure?: AIPendingFailure;
  /** For a delivered question, what the server says. */
  server?: 'asked' | 'running' | 'absent' | 'silent';
  /** It was stored, but its selection never became ready. */
  isPartial?: boolean;
};

/** What a person has to know. Nothing, while it is on its way. */
export type AIQuestionNotice =
  | 'preparing'
  | 'waiting'
  | 'picture'
  | 'unsendable'
  | 'uncertain'
  | 'partial'
  | 'unanswered';

/** The first line that fits applies. */
const NOTICES: readonly (readonly [
  AIQuestionNotice | undefined,
  (facts: AIQuestionFacts) => boolean,
])[] = [
  ['preparing', facts => facts.activity === 'preparing' && !!facts.isSlow],
  ['waiting', facts => facts.activity === 'waiting' && !!facts.isBusy],
  [undefined, facts => !!facts.activity || !!facts.isElsewhere],
  // Sending these could send them twice, or without their picture.
  ['picture', facts => facts.failure === 'source'],
  [
    'unsendable',
    facts => facts.failure === 'expired' || facts.failure === 'conflict',
  ],
  [undefined, facts => facts.server === 'asked' || facts.server === 'running'],
  ['uncertain', facts => facts.server === 'silent'],
  ['partial', facts => !!facts.isPartial],
  ['unanswered', () => true],
];

export function questionNotice(facts: AIQuestionFacts) {
  return NOTICES.find(([, applies]) => applies(facts))?.[0];
}

export function isQuestionSendable(failure?: AIPendingFailure) {
  return !['expired', 'conflict', 'source'].includes(failure ?? '');
}
