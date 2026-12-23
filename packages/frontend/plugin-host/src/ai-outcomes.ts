import { z } from 'zod';

/** How a proposal ended. `undone` follows `applied`. */
export const finalStatuses = [
  'applied',
  'undone',
  'rejected',
  'stale',
  'expired',
  'failed',
] as const;
export type AIFinalStatus = (typeof finalStatuses)[number];

const storageKey = 'ai-outcomes';
const mostOutcomes = 200;
const outcomes = z.array(
  z.object({
    id: z.string(),
    account: z.string(),
    sessionId: z.string(),
    status: z.enum(finalStatuses),
  })
);
type Outcome = z.infer<typeof outcomes>[number];

/**
 * What became of the proposals in chats, so that a chat still knows it after a
 * reload. The device keeps no content, only which proposal ended how.
 */
export class AIOutcomes {
  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'>) {}

  private read(): Outcome[] {
    try {
      const saved = outcomes.safeParse(
        JSON.parse(this.storage.getItem(storageKey) ?? '[]')
      );
      return saved.success ? saved.data : [];
    } catch {
      return [];
    }
  }

  save(outcome: Outcome) {
    // Another window may have added some since the last time.
    const others = this.read().filter(({ id }) => id !== outcome.id);
    try {
      this.storage.setItem(
        storageKey,
        JSON.stringify([...others, outcome].slice(-mostOutcomes))
      );
    } catch (error) {
      console.warn('The status of an AI proposal was not saved.', error);
    }
  }

  get(id: string, account: string | undefined) {
    return this.read().find(item => item.id === id && item.account === account)
      ?.status;
  }

  /** The newest last. */
  ofSession(sessionId: string, account: string | undefined) {
    return this.read()
      .filter(item => item.sessionId === sessionId && item.account === account)
      .map(({ id, status }) => ({ id, status }));
  }
}
