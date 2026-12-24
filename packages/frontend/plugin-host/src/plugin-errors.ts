import { errorText } from './errors';

const maxRecords = 50;

/** Objects that some plugin's log has already shown, with their stack. */
const reported = new WeakSet<object>();
/** The host stopped waiting for a plugin. It has the code of a slow server. */
const stalled = new WeakSet<object>();

export function markStalled(error: Error) {
  stalled.add(error);
}

type ErrorRecord = {
  time: number;
  /** What the plugin was doing, such as `activate` or `command:<id>`. */
  phase: string;
  /** Exactly what was thrown. */
  error: unknown;
};

function isObject(value: unknown): value is object {
  return (
    (typeof value === 'object' && value !== null) || typeof value === 'function'
  );
}

/** Log an error unless a plugin's log already did. */
export function logError(message: string, error: unknown) {
  if (!isObject(error) || !reported.has(error)) {
    console.error(message, error);
  }
}

/**
 * The last errors of one plugin. They stay in memory and leave the device only
 * when the user copies them.
 */
export class ErrorLog {
  readonly records: ErrorRecord[] = [];
  private readonly advice = new Set<string>();

  constructor(
    private readonly id: string,
    private readonly version: string,
    /** Loaded in developer mode. */
    private readonly development = false
  ) {}

  /** An error can pass several places on its way. Only the first one counts. */
  report(phase: string, error: unknown) {
    if (isObject(error)) {
      if (reported.has(error)) {
        return;
      }
      reported.add(error);
    }
    this.records.push({ time: Date.now(), phase, error });
    if (this.records.length > maxRecords) {
      this.records.shift();
    }
    // Pass the object itself, so that the console can show and link its stack.
    console.error(`[${this.id} ${this.version}] ${phase} failed`, error);
  }

  /** Something for the author, who only looks at it in developer mode. */
  advise(message: string) {
    if (this.development && !this.advice.has(message)) {
      this.advice.add(message);
      console.warn(`[${this.id} ${this.version}] ${message}`);
    }
  }

  /** Every record as text, for a bug report. */
  text() {
    return [
      `${this.id} ${this.version}`,
      ...this.records.map(
        ({ time, phase, error }) =>
          `${new Date(time).toISOString()} ${phase}\n${details(error)}`
      ),
    ].join('\n\n');
  }
}

function causes(error: unknown) {
  const chain: unknown[] = [];
  for (
    let next = error;
    next !== undefined && next !== null && chain.length < 5;
    next = next instanceof Error ? next.cause : undefined
  ) {
    chain.push(next);
  }
  return chain;
}

export function details(error: unknown) {
  return causes(error)
    .map(item => {
      const stack = item instanceof Error ? (item.stack ?? '') : '';
      const text = errorText(item);
      // Only Chromium repeats the message in the stack.
      return stack.includes(text) ? stack : [text, stack].join('\n').trim();
    })
    .join('\nCaused by: ');
}

// Codes that describe the surroundings of a plugin and not its code. The host
// and AFFiNE's AI use them for errors that a later start may not have.
const surroundings = new Set([
  'busy',
  'cancelled',
  'closed',
  'not_downloaded',
  'offline',
  'permission_denied',
  'provider',
  'quota',
  'read_only',
  'stale',
  'stale_context',
  'timeout',
  'transport',
  'unavailable',
]);

/**
 * Whether a start can have failed for a reason outside the plugin, such as a
 * lost connection. Such a start is no evidence against the plugin.
 */
export function isTransient(error: unknown) {
  const isOffline = globalThis.navigator?.onLine === false;
  return causes(error).some(item => {
    if (!isObject(item)) {
      return false;
    }
    if (stalled.has(item)) {
      return isOffline;
    }
    const { name, code, message } = item as Partial<Error & { code: unknown }>;
    return (
      name === 'AbortError' ||
      ((name === 'PluginError' || name === 'AIError') &&
        surroundings.has(String(code))) ||
      // Browsers report a failed fetch() with a plain TypeError.
      (isOffline &&
        item instanceof TypeError &&
        /fetch|network|load failed/i.test(String(message)))
    );
  });
}
