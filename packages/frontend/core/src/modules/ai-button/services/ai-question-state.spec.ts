import { expect, test } from 'vitest';

import { AIPendingConflictError } from './ai-pending-errors';
import {
  AI_QUESTION_STEPS,
  type AIQuestionFacts,
  type AIQuestionNotice,
  type AIQuestionStage,
  type AIQuestionStep,
  assertQuestionStep,
  isQuestionSendable,
  questionNotice,
  questionStage,
} from './ai-question-state';

const delivery = { sessionId: 'session', messageId: 'message' };
const stages: Record<AIQuestionStage, Parameters<typeof questionStage>[0]> = {
  stored: { status: 'pending' },
  claimed: { status: 'uncertain', attempt: 'a' },
  delivered: { status: 'uncertain', attempt: 'a', delivery },
  done: { status: 'acknowledged' },
};

test.each<[AIQuestionStep, AIQuestionStage[]]>([
  ['amend', ['stored']],
  ['claim', ['stored', 'claimed']],
  ['handOver', ['claimed', 'delivered']],
  ['release', ['claimed']],
  ['withdraw', ['delivered']],
  ['accept', ['delivered']],
  ['acknowledge', ['claimed', 'delivered']],
  ['discard', ['stored', 'claimed', 'delivered']],
])('%s is only possible for a question that is %j', (step, allowed) => {
  expect(Object.keys(AI_QUESTION_STEPS[step])).toEqual(allowed);
  for (const [stage, question] of Object.entries(stages)) {
    expect(questionStage(question)).toBe(stage);
    const run = () => assertQuestionStep(question, step);
    if (allowed.includes(stage as AIQuestionStage)) expect(run).not.toThrow();
    else expect(run).toThrow(AIPendingConflictError);
  }
});

test('a question the server may have never goes back without its word', () => {
  for (const [step, moves] of Object.entries(AI_QUESTION_STEPS)) {
    const next = (moves as Partial<Record<AIQuestionStage, AIQuestionStage>>)
      .delivered;
    if (next === 'stored' || next === 'claimed') expect(step).toBe('withdraw');
  }
  for (const moves of Object.values(AI_QUESTION_STEPS))
    expect(moves).not.toHaveProperty('done');
});

test.each<[string, AIQuestionFacts, AIQuestionNotice | undefined]>([
  ['just asked', { activity: 'preparing' }, undefined],
  [
    'its picture takes long',
    { activity: 'preparing', isSlow: true },
    'preparing',
  ],
  ['asked, chat opens', { activity: 'waiting' }, undefined],
  ['asked during an answer', { activity: 'waiting', isBusy: true }, 'waiting'],
  ['on its way', { activity: 'sending' }, undefined],
  ['failed, chat shows it', { activity: 'shown' }, undefined],
  ['another tab sends it', { isElsewhere: true, server: 'silent' }, undefined],
  ['reloaded before it was sent', {}, 'unanswered'],
  ['reloaded during the preparation', { isPartial: true }, 'partial'],
  ['reloaded, server not asked yet', { server: 'asked' }, undefined],
  ['reloaded, server answers it', { server: 'running' }, undefined],
  ['reloaded, server never got it', { server: 'absent' }, 'unanswered'],
  ['reloaded, no connection', { server: 'silent' }, 'uncertain'],
  ['its picture is gone', { failure: 'source' }, 'picture'],
  ['too old', { failure: 'expired', server: 'silent' }, 'unsendable'],
  ['changed twice', { failure: 'conflict' }, 'unsendable'],
  ['not saved', { failure: 'storage' }, 'unanswered'],
])('%s: a person sees %j as %s', (_case, facts, notice) => {
  expect(questionNotice(facts)).toBe(notice);
});

test('only a copy that is whole and known can be sent', () => {
  expect(isQuestionSendable()).toBe(true);
  expect(isQuestionSendable('storage')).toBe(true);
  for (const failure of ['expired', 'conflict', 'source'] as const)
    expect(isQuestionSendable(failure)).toBe(false);
});
