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

/**
 * How far a proposal was when the page was closed. Nothing of one that waited
 * was done, and of one that was being applied nobody knows.
 */
const openStatuses = ['waiting', 'applying'] as const;

const storageKey = 'ai-outcomes';
const mostOutcomes = 200;
const outcomes = z.array(
  z.object({
    id: z.string(),
    account: z.string(),
    sessionId: z.string(),
    status: z.enum([...finalStatuses, ...openStatuses]),
  })
);
type Outcome = z.infer<typeof outcomes>[number];
export type AIOutcomeStatus = Outcome['status'];

function known({ status }: Outcome): AIFinalStatus | undefined {
  if (status === 'applying') return;
  return status === 'waiting' ? 'expired' : status;
}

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
    const write = (items: Outcome[]) =>
      this.storage.setItem(
        storageKey,
        JSON.stringify(items.slice(-mostOutcomes))
      );
    try {
      write([...others, outcome]);
    } catch (error) {
      console.warn('The status of an AI proposal was not saved.', error);
      try {
        // An older status would be wrong. None says that it is not known.
        write(others);
      } catch {}
    }
  }

  get(id: string, account: string | undefined) {
    const outcome = this.read().find(
      item => item.id === id && item.account === account
    );
    return outcome && known(outcome);
  }

  /** The newest last. */
  ofSession(sessionId: string, account: string | undefined) {
    return this.read()
      .filter(item => item.sessionId === sessionId && item.account === account)
      .flatMap(item => {
        const status = known(item);
        return status ? [{ id: item.id, status }] : [];
      });
  }
}
