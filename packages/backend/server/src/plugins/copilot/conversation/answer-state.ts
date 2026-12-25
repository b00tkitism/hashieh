import { randomUUID } from 'node:crypto';

import { Injectable } from '@nestjs/common';

import { Cache } from '../../../base';
import { mapAnyError } from '../../../base/nestjs/exception';

/** An answer whose server is gone ends without a word, so it has to renew it. */
const RUNNING_TTL = 30_000;
const RENEW_INTERVAL = 10_000;
/** As long as a question can still be sent or withdrawn. */
const ENDED_TTL = 24 * 60 * 60 * 1000;

export type AnswerState = {
  /** Undefined when the last question of the chat is answered again. */
  messageId?: string;
  state: 'running' | 'answered' | 'stopped' | 'failed';
  /** What the page that asked was told. */
  error?: object;
};

type StoredAnswerState = AnswerState & { run: string };

/**
 * How the last answer of each chat goes. A page that was reloaded, or came back
 * later, asks for it, because only the page that asked hears of the end.
 */
@Injectable()
export class AnswerStates {
  constructor(private readonly cache: Cache) {}

  private key(userId: string, sessionId: string) {
    return `copilot:answer:${userId}:${sessionId}`;
  }

  async get(
    userId: string,
    sessionId: string
  ): Promise<AnswerState | undefined> {
    const stored = await this.cache.get<StoredAnswerState | undefined>(
      this.key(userId, sessionId)
    );
    if (!stored) return;
    const { run: _run, ...answer } = stored;
    return answer;
  }

  async start(userId: string, sessionId: string, messageId?: string) {
    const key = this.key(userId, sessionId);
    const run = randomUUID();
    const write = (answer: Omit<AnswerState, 'messageId'>, ttl: number) =>
      this.cache.set<StoredAnswerState>(
        key,
        { run, messageId, ...answer },
        { ttl }
      );
    await write({ state: 'running' }, RUNNING_TTL);
    let renewing: Promise<unknown> = Promise.resolve();
    const timer = setInterval(() => {
      renewing = write({ state: 'running' }, RUNNING_TTL);
    }, RENEW_INTERVAL);
    timer.unref();
    let isEnded = false;
    const end = async (answer: Omit<AnswerState, 'messageId'>) => {
      if (isEnded) return;
      isEnded = true;
      clearInterval(timer);
      await renewing;
      // A newer answer in the same chat is the one to ask for.
      const current = await this.cache.get<StoredAnswerState | undefined>(key);
      if (!current || current.run === run) await write(answer, ENDED_TTL);
    };
    const fail = (error: unknown) =>
      end({ state: 'failed', error: mapAnyError(error).toJSON() });
    return {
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
          await end({ state: 'stopped' });
        }
      },
    };
  }
}
