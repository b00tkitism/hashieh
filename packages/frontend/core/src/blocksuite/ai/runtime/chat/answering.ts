/**
 * The server finishes an answer after the page that asked for it has gone. This
 * remembers in which conversation that can be, so that the next page waits.
 */
const KEY = 'affine-ai-answering';
/** Longer than an answer takes. The person can stop waiting before. */
const LIMIT = 180_000;

function read(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return value && typeof value === 'object'
      ? (value as Record<string, number>)
      : {};
  } catch {
    return {};
  }
}

const remaining = (since: unknown) => {
  const left = typeof since === 'number' ? since + LIMIT - Date.now() : 0;
  return left > 0 && left <= LIMIT ? left : 0;
};

function write(sessionId: string, since?: number) {
  const entries = Object.entries(read()).filter(
    ([id, value]) => id !== sessionId && remaining(value)
  );
  if (since) entries.push([sessionId, since]);
  try {
    if (entries.length)
      localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries)));
    else localStorage.removeItem(KEY);
  } catch {}
}

export const answering = {
  start: (sessionId: string) => write(sessionId, Date.now()),
  end: (sessionId: string) => write(sessionId),
  /** How many milliseconds an answer can still be on its way. */
  left: (sessionId: string) => remaining(read()[sessionId]),
};
