import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { Injectable } from '@nestjs/common';

import {
  Cache,
  EventBus,
  InternalServerError,
  Mutex,
  OnEvent,
  TooManyRequest,
} from '../../../base';
import { mapAnyError } from '../../../base/nestjs/exception';

/** An answer whose server is gone ends without a word, so it has to renew it. */
const RUNNING_TTL = 30_000;
const RENEW_INTERVAL = 10_000;
/** As long as a question can still be sent or withdrawn. */
const ENDED_TTL = 24 * 60 * 60 * 1000;
/** For a request that is still on its way when its answer is stopped. */
const STOPPED_TTL = 60_000;
/** Saving a stopped answer takes a moment, unless its server is gone. */
const SAVE_LIMIT = 5_000;

declare global {
  interface Events {
    'copilot.answer.stopped': { answer: string };
  }
}

export type AnswerState = {
  /** Undefined when the last question of the chat is answered again. */
  messageId?: string;
  /** Tells this answer from the next one to the same question. */
  answerId: string;
  /** Only a person stops it. It fails without an error if it was cut off. */
  state: 'running' | 'answered' | 'stopped' | 'failed';
  /** What the page that asked was told. */
  error?: object;
};

type AnswerProgress = Pick<AnswerState, 'state' | 'error'>;

export type RunningAnswer = {
  /** Aborts when the person stops the answer. */
  signal: AbortSignal;
  fail: (error: unknown) => Promise<void>;
  /** Keeps the state until the stream ends. */
  follow: <Chunk>(stream: AsyncIterable<Chunk>) => AsyncGenerator<Chunk>;
};

/**
 * How the last answer of each chat goes. A page that was reloaded, or came back
 * later, asks for it, because only the page that asked hears of the end.
 */
@Injectable()
export class AnswerStates {
  /** The answers that this server writes. */
  private readonly running = new Map<string, AbortController>();

  constructor(
    private readonly cache: Cache,
    private readonly event: EventBus,
    private readonly mutex: Mutex
  ) {}

  private key(userId: string, sessionId: string) {
    return `copilot:answer:${userId}:${sessionId}`;
  }

  /** With the user, so that nobody can stop the answer of somebody else. */
  private stopKey(userId: string, sessionId: string, answerId: string) {
    return `copilot:answer-stop:${userId}:${sessionId}:${answerId}`;
  }

  async get(userId: string, sessionId: string) {
    return await this.cache.get<AnswerState | undefined>(
      this.key(userId, sessionId)
    );
  }

  /**
   * Ends an answer on whichever server writes it. What was written until then
   * stays. The request to the provider ends with the next piece of text that
   * the provider sends: before the first word, it stays open until then.
   */
  async stop(userId: string, sessionId: string, answerId: string) {
    const answer = this.stopKey(userId, sessionId, answerId);
    // Also while Redis does not reply.
    this.onStopped({ answer });
    const stored = await this.cache.set(answer, true, { ttl: STOPPED_TTL });
    if (!stored) throw new InternalServerError();
    this.onStopped({ answer });
    this.event.broadcast('copilot.answer.stopped', { answer });
  }

  /**
   * Records a question that was kept without starting an answer, so a page
   * that reloads sees it as stopped rather than failed. Never disturbs an
   * answer that is currently running, and never overwrites an existing state
   * unless a brand-new turn was just appended.
   */
  async recordStopped(
    userId: string,
    sessionId: string,
    messageId: string,
    wasNewlyAccepted: boolean
  ) {
    await using lock = await this.mutex.acquire(
      `copilot:answer:${userId}:${sessionId}`
    );
    if (!lock) return;
    const current = await this.get(userId, sessionId);
    if (current?.state === 'running') return;
    if (!wasNewlyAccepted && current) return;
    await this.cache.set<AnswerState>(
      this.key(userId, sessionId),
      { answerId: randomUUID(), messageId, state: 'stopped' },
      { ttl: ENDED_TTL }
    );
  }

  /**
   * Ends the answer that still runs in a chat, and waits until it is saved. A
   * broken connection does not end it, so it would be paid beside the one that
   * takes its place, and saved after it.
   */
  private async replace(userId: string, sessionId: string, answerId: string) {
    await this.stop(userId, sessionId, answerId);
    const until = Date.now() + SAVE_LIMIT;
    while (Date.now() < until) {
      const current = await this.get(userId, sessionId);
      if (current?.state !== 'running') return;
      await delay(50);
    }
  }

  @OnEvent('copilot.answer.stopped', { suppressError: true })
  onStopped({ answer }: Events['copilot.answer.stopped']) {
    this.running.get(answer)?.abort();
  }

  /**
   * A chat has one answer at a time. The next question or Retry takes the place
   * of one that still runs; the same request again is refused.
   */
  async start(
    userId: string,
    sessionId: string,
    messageId?: string,
    answerId: string = randomUUID(),
    retry = false
  ): Promise<RunningAnswer> {
    await using lock = await this.mutex.acquire(
      `copilot:answer:${userId}:${sessionId}`
    );
    if (!lock) throw new TooManyRequest('Server is busy');
    const last = await this.get(userId, sessionId);
    if (last?.state === 'running') {
      const isRepeated =
        last.answerId === answerId ||
        (!retry && !!messageId && last.messageId === messageId);
      if (isRepeated)
        throw new TooManyRequest('This question is being answered.');
      await this.replace(userId, sessionId, last.answerId);
    }
    const key = this.key(userId, sessionId);
    const write = (progress: AnswerProgress, ttl: number) =>
      this.cache.set<AnswerState>(
        key,
        { answerId, messageId, ...progress },
        { ttl }
      );
    const controller = new AbortController();
    const { signal } = controller;
    const stopKey = this.stopKey(userId, sessionId, answerId);
    await write({ state: 'running' }, RUNNING_TTL);
    this.running.set(stopKey, controller);
    if (await this.cache.get<boolean | undefined>(stopKey)) controller.abort();
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(() => {
      renewing = write({ state: 'running' }, RUNNING_TTL);
    }, RENEW_INTERVAL);
    timer.unref();
    let isEnded = false;
    const end = async (progress: AnswerProgress) => {
      if (isEnded) return;
      isEnded = true;
      clearInterval(timer);
      this.running.delete(stopKey);
      await renewing;
      // A newer answer in the same chat is the one to ask for.
      const current = await this.get(userId, sessionId);
      if (!current || current.answerId === answerId)
        await write(
          signal.aborted ? { state: 'stopped' } : progress,
          ENDED_TTL
        );
    };
    const fail = (error: unknown) =>
      end({ state: 'failed', error: mapAnyError(error).toJSON() });
    return {
      signal,
      fail,
      follow: async function* <Chunk>(
        stream: AsyncIterable<Chunk>
      ): AsyncGenerator<Chunk> {
        try {
          yield* stream;
          await end({ state: 'answered' });
        } catch (error) {
          await fail(error);
          throw error;
        } finally {
          await end({ state: 'failed' });
        }
      },
    };
  }
}
