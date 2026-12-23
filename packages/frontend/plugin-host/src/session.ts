import { PluginError } from './errors';

type Unreachable = 'offline' | 'timeout' | 'unavailable';

/** Who the server says is signed in. A failed lookup says nothing about that. */
export type Session =
  | { kind: 'account'; id: string }
  | { kind: 'anonymous' }
  | { kind: 'unreachable'; reason: Unreachable };

const firstLimitMs = 2_000;
const retryLimitMs = 4_000;
const retryDelayMs = 250;

export const unreachableReasons: Record<Unreachable, string> = {
  offline: 'this device is offline',
  timeout: 'the server did not answer in time',
  unavailable: 'the server could not be reached',
};

async function lookup(limitMs: number): Promise<Session> {
  const unreachable = (reason: Unreachable): Session => ({
    kind: 'unreachable',
    reason:
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? 'offline'
        : reason,
  });
  try {
    const response = await fetch('/api/auth/session', {
      cache: 'no-store',
      signal: AbortSignal.timeout(limitMs),
    });
    if (!response.ok) {
      return unreachable(response.status === 504 ? 'timeout' : 'unavailable');
    }
    const session = await response.json();
    if (!session || typeof session !== 'object' || Array.isArray(session)) {
      return unreachable('unavailable');
    }
    // AFFiNE serializes { user: undefined } as {} for anonymous requests.
    if (session.user === null || Object.keys(session).length === 0) {
      return { kind: 'anonymous' };
    }
    const id = session.user?.id;
    return typeof id === 'string' && id.trim()
      ? { kind: 'account', id }
      : unreachable('unavailable');
  } catch (error) {
    const timedOut =
      !!error &&
      typeof error === 'object' &&
      'name' in error &&
      error.name === 'TimeoutError';
    return unreachable(timedOut ? 'timeout' : 'unavailable');
  }
}

/** Ask the web app's server. A retry gives a slow server more time. */
export async function readSession({ retry = true } = {}): Promise<Session> {
  const session = await lookup(firstLimitMs);
  if (
    !retry ||
    session.kind !== 'unreachable' ||
    session.reason === 'offline'
  ) {
    return session;
  }
  if (session.reason !== 'timeout') {
    await new Promise(resolve => setTimeout(resolve, retryDelayMs));
  }
  return lookup(retryLimitMs);
}

/** The storage scope of a known session. Anonymous web users share one. */
export function sessionAccount(
  session: Exclude<Session, { kind: 'unreachable' }>
) {
  return session.kind === 'account' ? session.id : 'local';
}

/** Throws `stale` for another account and a retryable code for a failed lookup. */
export function assertSession(session: Session, account: string) {
  if (session.kind === 'unreachable') {
    throw new PluginError(
      session.reason,
      `Could not check your session: ${unreachableReasons[session.reason]}.`
    );
  }
  if (sessionAccount(session) !== account) {
    throw new PluginError('stale', 'Session changed. Reload to retry.');
  }
}
